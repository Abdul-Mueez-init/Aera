/**
 * Technician pricing rulings (owner-approved 2026-12-17), Patch A1.
 *
 * 1. No technician-facing response carries a price (approved-quote lines,
 *    part prices, change-request estimates, priced likelyParts) — the data
 *    must never reach the phone or its read cache. Office responses are
 *    unchanged.
 * 2. The customer's phone is returned to the ASSIGNED technician only;
 *    customer email is never returned to a technician.
 *
 * Flags are set before src imports (env.ts parses once at load).
 */
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

process.env.COMPLETION_REVIEW_ENABLED = "true";

type App = ReturnType<(typeof import("../src/app.js"))["buildApp"]>;
type PrismaClient = (typeof import("../src/db/prisma.js"))["prisma"];

let app: App;
let prisma: PrismaClient;
const createdCompanyIds: string[] = [];

beforeAll(async () => {
  app = (await import("../src/app.js")).buildApp();
  prisma = (await import("../src/db/prisma.js")).prisma;
}, 60000);

afterAll(async () => {
  await prisma.job.deleteMany({
    where: { companyId: { in: createdCompanyIds } },
  });
});

const CUSTOMER_PHONE = "+15125550142";
const CUSTOMER_EMAIL_PREFIX = "casey-customer";
const PART_PRICE = 98765;
const QUOTE_PRICE = 123400;
const CHANGE_PRICE = 54321;
const FINDING_PRICE = 45600;

// Any of these appearing anywhere in a technician body is a leak.
const FORBIDDEN_KEYS = [
  "unitPriceMinor",
  "totalMinor",
  "estimatedPriceMinor",
  "subtotalMinor",
  "balanceDueMinor",
];
const FORBIDDEN_VALUES = [PART_PRICE, QUOTE_PRICE, CHANGE_PRICE, FINDING_PRICE];

function expectNoPrices(body: unknown) {
  const text = JSON.stringify(body);
  for (const key of FORBIDDEN_KEYS) {
    expect(text, `body leaked key ${key}`).not.toContain(`"${key}"`);
  }
  for (const value of FORBIDDEN_VALUES) {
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
  createdCompanyIds.push(res.body.data.company.id as string);
  return {
    token: res.body.data.accessToken as string,
    companyId: res.body.data.company.id as string,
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

async function createTarget(ownerToken: string) {
  const customer = await request(app)
    .post("/api/v1/customers")
    .set(bearer(ownerToken))
    .send({
      firstName: "Casey",
      lastName: "Customer",
      phone: CUSTOMER_PHONE,
      email: `${CUSTOMER_EMAIL_PREFIX}-${suffix("c")}@example.com`,
    });
  expect(customer.status).toBe(201);
  const customerId = customer.body.data.id as string;
  const address = await request(app)
    .post(`/api/v1/customers/${customerId}/addresses`)
    .set(bearer(ownerToken))
    .send({
      label: "Home",
      line1: "1 Main St",
      city: "Austin",
      countryCode: "US",
    });
  expect(address.status).toBe(201);
  return { customerId, serviceAddressId: address.body.data.id as string };
}

async function seedActiveJob(
  owner: { token: string; companyId: string },
  technicianId: string,
) {
  const target = await createTarget(owner.token);
  const created = await request(app)
    .post("/api/v1/jobs")
    .set(bearer(owner.token))
    .send({
      ...target,
      serviceType: "AC repair",
      problemDescription: "No cooling",
    });
  expect(created.status).toBe(201);
  const jobId = created.body.data.id as string;
  await prisma.job.update({
    where: { id: jobId },
    data: {
      assignedTechnicianId: technicianId,
      status: "IN_PROGRESS",
      startedAt: new Date(),
      scheduledStart: new Date(),
      scheduledEnd: new Date(Date.now() + 3_600_000),
    },
  });
  // Approved quote the technician executes against (carries prices).
  await prisma.quote.create({
    data: {
      companyId: owner.companyId,
      customerId: target.customerId,
      jobId,
      status: "APPROVED",
      subtotalMinor: BigInt(QUOTE_PRICE),
      totalMinor: BigInt(QUOTE_PRICE),
      currency: "USD",
      approvedAt: new Date(),
      items: {
        create: [
          {
            companyId: owner.companyId,
            description: "Replace compressor",
            quantity: 1,
            unitPriceMinor: BigInt(QUOTE_PRICE),
            totalMinor: BigInt(QUOTE_PRICE),
            sortOrder: 0,
          },
        ],
      },
    },
  });
  return { jobId, ...target };
}

describe("technician price redaction and customer phone", () => {
  let ownerA: Awaited<ReturnType<typeof registerOwner>>;
  let techA: Awaited<ReturnType<typeof inviteTechnician>>;
  let otherTechA: Awaited<ReturnType<typeof inviteTechnician>>;
  let ownerB: Awaited<ReturnType<typeof registerOwner>>;
  let techB: Awaited<ReturnType<typeof inviteTechnician>>;
  let jobId: string;
  let changeRequestId: string;

  beforeAll(async () => {
    ownerA = await registerOwner("redact-a");
    techA = await inviteTechnician(ownerA.token, "techa");
    otherTechA = await inviteTechnician(ownerA.token, "othertecha");
    ownerB = await registerOwner("redact-b");
    techB = await inviteTechnician(ownerB.token, "techb");
    ({ jobId } = await seedActiveJob(ownerA, techA.userId));
  });

  it("assigned technician: job detail has phone, no email, no prices", async () => {
    // Logging a part first so the parts list is non-empty.
    const part = await request(app)
      .post(`/api/v1/jobs/${jobId}/parts`)
      .set(bearer(techA.token))
      .send({
        name: "Capacitor",
        quantity: 1,
        unitPriceMinor: PART_PRICE,
        currency: "USD",
      });
    expect(part.status).toBe(201);
    expectNoPrices(part.body);
    expect(part.body.data.name).toBe("Capacitor");

    // A2: a technician-sent price is discarded, so the office prices the
    // part afterwards. The price now exists in the database and the
    // technician must still never see it.
    const priced = await request(app)
      .patch(`/api/v1/jobs/${jobId}/parts/${part.body.data.id as string}`)
      .set(bearer(ownerA.token))
      .send({ unitPriceMinor: PART_PRICE });
    expect(priced.status).toBe(200);

    const res = await request(app)
      .get(`/api/v1/jobs/${jobId}`)
      .set(bearer(techA.token));
    expect(res.status).toBe(200);
    expect(res.body.data.customer.phone).toBe(CUSTOMER_PHONE);
    expect(res.body.data.customer.email).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain(CUSTOMER_EMAIL_PREFIX);
    expect(res.body.data.parts).toHaveLength(1);
    expect(res.body.data.parts[0].name).toBe("Capacitor");
    // The approved scope is still visible, just without money.
    expect(res.body.data.quotes[0].items[0].description).toBe(
      "Replace compressor",
    );
    expectNoPrices(res.body);
  });

  it("assigned technician: list and Today carry phone and no prices", async () => {
    const list = await request(app)
      .get("/api/v1/jobs")
      .set(bearer(techA.token));
    expect(list.status).toBe(200);
    expect(list.body.data.items).toHaveLength(1);
    expect(list.body.data.items[0].customer.phone).toBe(CUSTOMER_PHONE);
    expect(list.body.data.items[0].customer.email).toBeUndefined();
    expectNoPrices(list.body);

    const today = await request(app)
      .get("/api/v1/jobs/today")
      .query({ date: new Date().toISOString().slice(0, 10) })
      .set(bearer(techA.token));
    expect(today.status).toBe(200);
    expect(today.body.data.jobs).toHaveLength(1);
    for (const job of today.body.data.jobs as Array<{
      customer: { phone?: string; email?: string };
    }>) {
      expect(job.customer.phone).toBe(CUSTOMER_PHONE);
      expect(job.customer.email).toBeUndefined();
    }
    expectNoPrices(today.body);
  });

  it("unassigned technician gets 403 and no phone anywhere", async () => {
    const res = await request(app)
      .get(`/api/v1/jobs/${jobId}`)
      .set(bearer(otherTechA.token));
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("AUTH_FORBIDDEN");
    expect(JSON.stringify(res.body)).not.toContain(CUSTOMER_PHONE);

    const list = await request(app)
      .get("/api/v1/jobs")
      .set(bearer(otherTechA.token));
    expect(list.status).toBe(200);
    expect(list.body.data.items).toHaveLength(0);
    expect(JSON.stringify(list.body)).not.toContain(CUSTOMER_PHONE);

    const today = await request(app)
      .get("/api/v1/jobs/today")
      .query({ date: new Date().toISOString().slice(0, 10) })
      .set(bearer(otherTechA.token));
    expect(today.status).toBe(200);
    expect(today.body.data.jobs).toHaveLength(0);
  });

  it("technician in another company cannot see the job or phone", async () => {
    const res = await request(app)
      .get(`/api/v1/jobs/${jobId}`)
      .set(bearer(techB.token));
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("RESOURCE_NOT_FOUND");
    expect(JSON.stringify(res.body)).not.toContain(CUSTOMER_PHONE);
  });

  it("technician status transition response carries no prices", async () => {
    const res = await request(app)
      .post(`/api/v1/jobs/${jobId}/status`)
      .set(bearer(techA.token))
      .send({ status: "WAITING_PARTS", reason: "Waiting on compressor" });
    expect(res.status).toBe(200);
    expect(res.body.data.customer.phone).toBe(CUSTOMER_PHONE);
    expectNoPrices(res.body);

    const back = await request(app)
      .post(`/api/v1/jobs/${jobId}/status`)
      .set(bearer(techA.token))
      .send({ status: "IN_PROGRESS" });
    expect(back.status).toBe(200);
  });

  it("change requests: technician never sees the estimate, office does", async () => {
    const created = await request(app)
      .post(`/api/v1/jobs/${jobId}/change-requests`)
      .set(bearer(techA.token))
      .send({
        reason: "Extra duct work",
        description: "Duct is split behind the wall",
        estimatedPriceMinor: CHANGE_PRICE,
        currency: "USD",
      });
    expect(created.status).toBe(201);
    expectNoPrices(created.body);
    expect(created.body.data.reason).toBe("Extra duct work");
    changeRequestId = created.body.data.id as string;

    // A2: the technician's estimate is discarded; the office prices the
    // request afterwards and the technician still never sees it.
    const priced = await request(app)
      .patch(`/api/v1/jobs/${jobId}/change-requests/${changeRequestId}`)
      .set(bearer(ownerA.token))
      .send({ estimatedPriceMinor: CHANGE_PRICE });
    expect(priced.status).toBe(200);

    const list = await request(app)
      .get(`/api/v1/jobs/${jobId}/change-requests`)
      .set(bearer(techA.token));
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expectNoPrices(list.body);

    const officeList = await request(app)
      .get(`/api/v1/jobs/${jobId}/change-requests`)
      .set(bearer(ownerA.token));
    expect(officeList.status).toBe(200);
    expect(officeList.body.data[0].estimatedPriceMinor).toBe(
      String(CHANGE_PRICE),
    );

    // Withdraw response (technician-callable) is redacted too.
    const withdrawn = await request(app)
      .post(`/api/v1/jobs/${jobId}/change-requests/${changeRequestId}/withdraw`)
      .set(bearer(techA.token));
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.data.status).toBe("WITHDRAWN");
    expectNoPrices(withdrawn.body);
  });

  it("findings: priced likelyParts are stripped on read and discarded on write", async () => {
    // Office writes a priced finding; the technician must not read the price.
    const officeFinding = await request(app)
      .post(`/api/v1/jobs/${jobId}/findings`)
      .set(bearer(ownerA.token))
      .send({
        summary: "Failed capacitor",
        customerVisible: true,
        likelyParts: [
          { name: "Capacitor", quantity: 1, unitPriceMinor: FINDING_PRICE },
        ],
      });
    expect(officeFinding.status).toBe(201);
    expect(JSON.stringify(officeFinding.body)).toContain(String(FINDING_PRICE));

    // Technician writes a priced finding; the price is never stored.
    const techFinding = await request(app)
      .post(`/api/v1/jobs/${jobId}/findings`)
      .set(bearer(techA.token))
      .send({
        summary: "Contactor pitted",
        customerVisible: true,
        likelyParts: [
          { name: "Contactor", quantity: 1, unitPriceMinor: FINDING_PRICE },
        ],
      });
    expect(techFinding.status).toBe(201);
    expectNoPrices(techFinding.body);
    expect(techFinding.body.data.likelyParts[0].name).toBe("Contactor");
    const stored = await prisma.jobFinding.findUniqueOrThrow({
      where: { id: techFinding.body.data.id as string },
    });
    expect(JSON.stringify(stored.likelyParts)).not.toContain(
      String(FINDING_PRICE),
    );

    const techRead = await request(app)
      .get(`/api/v1/jobs/${jobId}/findings`)
      .set(bearer(techA.token));
    expect(techRead.status).toBe(200);
    expect(techRead.body.data).toHaveLength(2);
    expectNoPrices(techRead.body);
    const names = (
      techRead.body.data as Array<{ likelyParts: Array<{ name: string }> }>
    ).map((finding) => finding.likelyParts[0].name);
    expect(names).toEqual(expect.arrayContaining(["Capacitor", "Contactor"]));

    const officeRead = await request(app)
      .get(`/api/v1/jobs/${jobId}/findings`)
      .set(bearer(ownerA.token));
    expect(JSON.stringify(officeRead.body)).toContain(String(FINDING_PRICE));
  });

  it("office responses are unchanged: prices and customer contact remain", async () => {
    const res = await request(app)
      .get(`/api/v1/jobs/${jobId}`)
      .set(bearer(ownerA.token));
    expect(res.status).toBe(200);
    expect(res.body.data.customer.phone).toBe(CUSTOMER_PHONE);
    expect(typeof res.body.data.customer.email).toBe("string");
    expect(res.body.data.parts[0].unitPriceMinor).toBe(String(PART_PRICE));
    expect(res.body.data.quotes[0].items[0].unitPriceMinor).toBe(
      String(QUOTE_PRICE),
    );
    expect(res.body.data.quotes[0].items[0].totalMinor).toBe(
      String(QUOTE_PRICE),
    );
  });
});
