/**
 * Task 2.2a — GET /api/v1/exports/company-data (full company data export).
 *
 * Fixtures are written directly with Prisma so every field is exact.
 */
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { prisma } from "../src/db/prisma.js";
import {
  beginCompanyExport,
  streamCompanyExport,
  type ExportSink,
} from "../src/modules/exports/company-export.service.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const app = buildApp();
const createdCompanyIds: string[] = [];
let sequence = 1;

afterAll(async () => {
  // Children first: these links are ON DELETE RESTRICT.
  const where = { companyId: { in: createdCompanyIds } };
  await prisma.serviceAgreementVisit.deleteMany({ where });
  await prisma.refund.deleteMany({ where });
  await prisma.payment.deleteMany({ where });
  await prisma.invoice.deleteMany({ where });
  await prisma.job.deleteMany({ where });
  await prisma.quoteFollowUpAttempt.deleteMany({ where });
  await prisma.quote.deleteMany({ where });
  await prisma.serviceAgreement.deleteMany({ where });
  await prisma.equipment.deleteMany({ where });
});

function uniqueSuffix(label: string) {
  return `${label}-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
}

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

async function registerOwner(label: string) {
  const suffix = uniqueSuffix(label);
  const email = `owner-${suffix}@example.com`;
  const res = await request(app)
    .post("/api/v1/auth/register")
    .send({
      email,
      password: "correct-horse-battery-staple",
      firstName: "Owner",
      lastName: label,
      companyName: `Company ${suffix}`,
    });
  expect(res.status).toBe(201);
  const companyId = res.body.data.company.id as string;
  createdCompanyIds.push(companyId);
  return { token: res.body.data.accessToken as string, companyId, email };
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

/** Leaves an invitation pending, so the member row carries a token hash. */
async function invitePending(ownerToken: string) {
  const email = `pending-${uniqueSuffix("rep")}@example.com`;
  const invite = await request(app)
    .post("/api/v1/companies/current/invitations")
    .set(bearer(ownerToken))
    .send({
      email,
      firstName: "Pending",
      lastName: "Person",
      role: "DISPATCHER",
    });
  expect(invite.status).toBe(201);
  return email;
}

/** Downloads the export and returns the raw text (never auto-parsed). */
async function download(token?: string) {
  const req = request(app).get("/api/v1/exports/company-data");
  if (token) {
    req.set(bearer(token));
  }
  const res = await req.buffer(true).parse((incoming, callback) => {
    let data = "";
    incoming.setEncoding("utf8");
    incoming.on("data", (chunk: string) => {
      data += chunk;
    });
    incoming.on("end", () => callback(null, data));
  });
  return { status: res.status, headers: res.headers, raw: res.body as string };
}

type Doc = {
  exportVersion: number;
  exportedAt: string;
  company: { id: string; name: string };
  counts: Record<string, number>;
} & Record<string, unknown>;
type DocRow = { id: string } & Record<string, unknown>;

function parseDoc(raw: string): Doc {
  return JSON.parse(raw) as Doc;
}

function rows(doc: Doc, key: string): DocRow[] {
  const value = doc[key];
  expect(Array.isArray(value), `${key} must be an array`).toBe(true);
  return value as DocRow[];
}

function idsOf(doc: Doc, key: string): string[] {
  return rows(doc, key).map((row) => row.id);
}

/** Every key that appears anywhere in the document. */
function collectKeys(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, into);
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      into.add(key);
      collectKeys(item, into);
    }
  }
  return into;
}

async function seedCompanyData(companyId: string, label: string) {
  const customer = await prisma.customer.create({
    data: {
      companyId,
      firstName: `First${label}`,
      lastName: `Last${label}`,
      email: `customer-${label}@example.com`,
      notes: `internal note ${label}`,
    },
  });
  const deletedCustomer = await prisma.customer.create({
    data: {
      companyId,
      firstName: "Removed",
      lastName: label,
      status: "ARCHIVED",
      deletedAt: new Date(),
    },
  });
  const address = await prisma.serviceAddress.create({
    data: {
      companyId,
      customerId: customer.id,
      label: "Home",
      line1: `1 ${label} St`,
      city: "Austin",
      countryCode: "US",
    },
  });
  const equipment = await prisma.equipment.create({
    data: {
      companyId,
      customerId: customer.id,
      serviceAddressId: address.id,
      type: "AC",
      make: "Carrier",
      model: "24ACC",
      serialNumber: `SN-${label}`,
      nameplatePhotoKey: `nameplate-secret-key-${label}`,
    },
  });
  const agreement = await prisma.serviceAgreement.create({
    data: {
      companyId,
      customerId: customer.id,
      equipmentId: equipment.id,
      planName: `Gold ${label}`,
      startDate: new Date("2026-01-01"),
      endDate: new Date("2026-12-31"),
      visitsIncluded: 2,
      priceMinor: 12000n,
      currency: "USD",
      billingCycle: "ANNUAL",
    },
  });
  const pricebookItem = await prisma.pricebookItem.create({
    data: { companyId, name: `Tune-up ${label}`, unitPriceMinor: 8900n },
  });
  const quote = await prisma.quote.create({
    data: {
      companyId,
      customerId: customer.id,
      status: "SENT",
      currency: "USD",
      subtotalMinor: 10000n,
      totalMinor: 10000n,
      shareToken: `share-token-secret-${label}`,
    },
  });
  const quoteItem = await prisma.quoteItem.create({
    data: {
      companyId,
      quoteId: quote.id,
      description: `Capacitor ${label}`,
      quantity: 1,
      unitPriceMinor: 10000n,
      totalMinor: 10000n,
      sortOrder: 0,
    },
  });
  const credential = await prisma.agentCredential.create({
    data: {
      companyId,
      label: `agent-${label}`,
      keyPrefix: "aera_tst",
      keyHash: `key-hash-secret-${label}-${randomUUID()}`,
    },
  });
  const followUp = await prisma.quoteFollowUpAttempt.create({
    data: {
      companyId,
      quoteId: quote.id,
      customerId: customer.id,
      credentialId: credential.id,
      callId: `call-id-secret-${label}`,
      outcome: "DO_NOT_CALL",
      phoneDigits: "15125550100",
      note: `follow-up note ${label}`,
      bodyFingerprint: `fingerprint-secret-${label}`,
    },
  });
  const job = await prisma.job.create({
    data: {
      companyId,
      customerId: customer.id,
      serviceAddressId: address.id,
      jobNumber: sequence++,
      serviceType: "AC repair",
      problemDescription: `No cooling ${label}`,
      handshakeFailedAttempts: 3,
    },
  });
  const jobPart = await prisma.jobPart.create({
    data: {
      companyId,
      jobId: job.id,
      name: `Contactor ${label}`,
      quantity: 2,
      unitPriceMinor: 4500n,
      currency: "USD",
    },
  });
  const visit = await prisma.serviceAgreementVisit.create({
    data: { companyId, agreementId: agreement.id, jobId: job.id },
  });
  const invoice = await prisma.invoice.create({
    data: {
      companyId,
      customerId: customer.id,
      jobId: job.id,
      invoiceNumber: `INV-${label}`,
      status: "PAID",
      subtotalMinor: 10000n,
      totalMinor: 10000n,
      amountPaidMinor: 10000n,
      balanceDueMinor: 0n,
      currency: "USD",
    },
  });
  const invoiceItem = await prisma.invoiceItem.create({
    data: {
      companyId,
      invoiceId: invoice.id,
      description: `Labour ${label}`,
      quantity: 1,
      unitPriceMinor: 10000n,
      totalMinor: 10000n,
      sortOrder: 0,
    },
  });
  const payment = await prisma.payment.create({
    data: {
      companyId,
      invoiceId: invoice.id,
      amountMinor: 10000n,
      currency: "USD",
      method: "CASH",
      idempotencyKey: `idempotency-secret-${label}`,
    },
  });
  const refund = await prisma.refund.create({
    data: {
      companyId,
      paymentId: payment.id,
      invoiceId: invoice.id,
      amountMinor: 500n,
      reason: "goodwill",
      status: "COMPLETED",
    },
  });
  return {
    customer,
    deletedCustomer,
    address,
    equipment,
    agreement,
    pricebookItem,
    quote,
    quoteItem,
    followUp,
    job,
    jobPart,
    visit,
    invoice,
    invoiceItem,
    payment,
    refund,
  };
}

type Seeded = Awaited<ReturnType<typeof seedCompanyData>>;

function seededIds(seeded: Seeded): string[] {
  return Object.values(seeded).map((row) => row.id);
}

function collectingSink() {
  const chunks: string[] = [];
  const sink: ExportSink = {
    async write(chunk) {
      chunks.push(chunk);
    },
  };
  return { chunks, sink };
}

describe("GET /api/v1/exports/company-data", () => {
  it("gives the owner one JSON file holding every required section", async () => {
    const owner = await registerOwner("contents");
    const seeded = await seedCompanyData(owner.companyId, "alpha");
    const pendingEmail = await invitePending(owner.token);

    const res = await download(owner.token);

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
    expect(res.headers["content-disposition"]).toMatch(
      /^attachment; filename="aera-export-\d{4}-\d{2}-\d{2}\.json"$/,
    );
    expect(res.headers["cache-control"]).toBe("no-store");

    const doc = parseDoc(res.raw);
    expect(doc.exportVersion).toBe(1);
    expect(Number.isNaN(Date.parse(doc.exportedAt))).toBe(false);
    expect(doc.company.id).toBe(owner.companyId);

    const expectations: Array<[string, string[]]> = [
      ["customers", [seeded.customer.id, seeded.deletedCustomer.id]],
      ["serviceAddresses", [seeded.address.id]],
      ["equipment", [seeded.equipment.id]],
      ["serviceAgreements", [seeded.agreement.id]],
      ["serviceAgreementVisits", [seeded.visit.id]],
      ["pricebookItems", [seeded.pricebookItem.id]],
      ["jobs", [seeded.job.id]],
      ["jobParts", [seeded.jobPart.id]],
      ["quotes", [seeded.quote.id]],
      ["quoteItems", [seeded.quoteItem.id]],
      ["quoteFollowUpAttempts", [seeded.followUp.id]],
      ["invoices", [seeded.invoice.id]],
      ["invoiceItems", [seeded.invoiceItem.id]],
      ["payments", [seeded.payment.id]],
      ["refunds", [seeded.refund.id]],
    ];
    for (const [key, ids] of expectations) {
      expect(idsOf(doc, key), key).toEqual(expect.arrayContaining(ids));
    }

    // Soft-deleted data is still the owner's data.
    const removed = rows(doc, "customers").find(
      (row) => row.id === seeded.deletedCustomer.id,
    );
    expect(removed?.deletedAt).toEqual(expect.any(String));

    // Money is exact: BigInt minor units travel as strings.
    expect(rows(doc, "payments")[0]?.amountMinor).toBe("10000");
    expect(rows(doc, "serviceAgreements")[0]?.priceMinor).toBe("12000");
    expect(rows(doc, "quotes")[0]?.totalMinor).toBe("10000");
    expect(
      rows(doc, "pricebookItems").map((row) => row.unitPriceMinor),
    ).toContain("8900");

    // Follow-up calls: exactly the allowlisted fields.
    expect(rows(doc, "quoteFollowUpAttempts")).toEqual([
      {
        id: seeded.followUp.id,
        quoteId: seeded.quote.id,
        customerId: seeded.customer.id,
        outcome: "DO_NOT_CALL",
        phoneDigits: "15125550100",
        note: "follow-up note alpha",
        createdAt: seeded.followUp.createdAt.toISOString(),
      },
    ]);

    // Team: the owner and the pending invitee, with plain facts only.
    const team = rows(doc, "teamMembers");
    expect(team.find((row) => row.email === owner.email)?.role).toBe("OWNER");
    expect(team.find((row) => row.email === pendingEmail)?.status).toBe(
      "INVITED",
    );

    // counts agrees with what was actually written, for every section.
    for (const [key, count] of Object.entries(doc.counts)) {
      expect(rows(doc, key).length, key).toBe(count);
    }
    expect(Object.keys(doc.counts)).toHaveLength(16);
  });

  it("never includes another company's data", async () => {
    const a = await registerOwner("iso-a");
    const b = await registerOwner("iso-b");
    const seededA = await seedCompanyData(a.companyId, "isoa");
    const seededB = await seedCompanyData(b.companyId, "isob");

    const resA = await download(a.token);
    const resB = await download(b.token);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);

    for (const id of seededIds(seededB)) {
      expect(resA.raw).not.toContain(id);
    }
    expect(resA.raw).not.toContain(b.companyId);
    expect(resA.raw).not.toContain(b.email);
    expect(resA.raw).not.toContain("isob");
    expect(parseDoc(resA.raw).company.id).toBe(a.companyId);
    expect(parseDoc(resA.raw).counts.customers).toBe(2);
    expect(parseDoc(resA.raw).counts.jobs).toBe(1);

    for (const id of seededIds(seededA)) {
      expect(resB.raw).not.toContain(id);
    }
    expect(resB.raw).not.toContain(a.email);
    expect(resB.raw).not.toContain("isoa");
  });

  it("never contains passwords, tokens, hashes or internal keys", async () => {
    const owner = await registerOwner("secrets");
    await seedCompanyData(owner.companyId, "sec");
    await invitePending(owner.token);

    const ownerMember = await prisma.companyMember.findFirstOrThrow({
      where: { companyId: owner.companyId, role: "OWNER" },
      include: { user: true },
    });
    const pendingMember = await prisma.companyMember.findFirstOrThrow({
      where: { companyId: owner.companyId, invitationTokenHash: { not: null } },
    });
    const session = await prisma.refreshSession.findFirstOrThrow({
      where: { companyId: owner.companyId },
    });
    const passwordHash = ownerMember.user.passwordHash;
    expect(passwordHash).toBeTruthy();

    const res = await download(owner.token);
    expect(res.status).toBe(200);

    // Real secret values seen in the database must not appear anywhere.
    for (const secret of [
      passwordHash as string,
      pendingMember.invitationTokenHash as string,
      session.tokenHash,
      "share-token-secret-sec",
      "idempotency-secret-sec",
      "nameplate-secret-key-sec",
      "key-hash-secret-sec",
      "call-id-secret-sec",
      "fingerprint-secret-sec",
    ]) {
      expect(res.raw).not.toContain(secret);
    }

    // And no secret-bearing or internal field name appears at all.
    const keys = collectKeys(parseDoc(res.raw));
    for (const forbidden of [
      "passwordHash",
      "invitationTokenHash",
      "invitationTokenExpiresAt",
      "tokenHash",
      "shareToken",
      "idempotencyKey",
      "nameplatePhotoKey",
      "avatarUrl",
      "logoObjectKey",
      "handshakeFailedAttempts",
      "handshakeLockedUntil",
      "handshakeVersion",
      "credentialId",
      "callId",
      "bodyFingerprint",
      "keyHash",
    ]) {
      expect(keys.has(forbidden), forbidden).toBe(false);
    }
  });

  it("answers 403 to a dispatcher and a technician, 401 without a login", async () => {
    const owner = await registerOwner("roles");
    await seedCompanyData(owner.companyId, "roles");
    const dispatcherToken = await inviteAndAccept(owner.token, "DISPATCHER");
    const technicianToken = await inviteAndAccept(owner.token, "TECHNICIAN");

    for (const token of [dispatcherToken, technicianToken]) {
      const res = await download(token);
      expect(res.status).toBe(403);
      expect(JSON.parse(res.raw).error.code).toBe("AUTH_FORBIDDEN");
      expect(res.raw).not.toContain("exportVersion");
      expect(res.raw).not.toContain("customers");
    }

    const anonymous = await download();
    expect(anonymous.status).toBe(401);
  });

  it("allows one export per company at a time", async () => {
    const owner = await registerOwner("busy");

    const release = beginCompanyExport(owner.companyId);
    expect(release).not.toBeNull();
    expect(beginCompanyExport(owner.companyId)).toBeNull();

    const busy = await download(owner.token);
    expect(busy.status).toBe(429);
    expect(JSON.parse(busy.raw).error.code).toBe("EXPORT_IN_PROGRESS");

    release?.();
    const again = await download(owner.token);
    expect(again.status).toBe(200);
  });
});

describe("streamCompanyExport", () => {
  it("pages through every row once, in order, across page boundaries", async () => {
    const owner = await registerOwner("paging");
    await prisma.customer.createMany({
      data: Array.from({ length: 5 }, (_, index) => ({
        companyId: owner.companyId,
        firstName: `Bulk${index}`,
        lastName: "Customer",
      })),
    });

    const { chunks, sink } = collectingSink();
    const counts = await streamCompanyExport(owner.companyId, sink, {
      pageSize: 2,
    });

    const doc = parseDoc(chunks.join(""));
    const expected = (
      await prisma.customer.findMany({
        where: { companyId: owner.companyId },
        orderBy: { id: "asc" },
        select: { id: true },
      })
    ).map((row) => row.id);
    expect(expected).toHaveLength(5);
    expect(idsOf(doc, "customers")).toEqual(expected);
    expect(counts.customers).toBe(5);
    expect(doc.counts.customers).toBe(5);
  });

  it("leaves unparseable output when the reader goes away mid-export", async () => {
    const owner = await registerOwner("dropped");
    await seedCompanyData(owner.companyId, "drop");

    const chunks: string[] = [];
    const sink: ExportSink = {
      async write(chunk) {
        chunks.push(chunk);
        if (chunks.length === 4) {
          throw new Error("Client disconnected");
        }
      },
    };

    await expect(streamCompanyExport(owner.companyId, sink)).rejects.toThrow(
      "Client disconnected",
    );
    expect(() => JSON.parse(chunks.join(""))).toThrow();
  });

  it("stops when its signal is aborted and never completes the document", async () => {
    const owner = await registerOwner("aborted");
    const { chunks, sink } = collectingSink();

    await expect(
      streamCompanyExport(owner.companyId, sink, {
        signal: AbortSignal.abort(new Error("Export time limit reached")),
      }),
    ).rejects.toThrow("Export time limit reached");
    expect(() => JSON.parse(chunks.join(""))).toThrow();
    expect(chunks.join("")).not.toContain('"counts"');
  });

  it("writes nothing for a company that does not exist", async () => {
    const { chunks, sink } = collectingSink();

    await expect(streamCompanyExport(randomUUID(), sink)).rejects.toMatchObject(
      { code: "COMPANY_NOT_FOUND", statusCode: 404 },
    );
    expect(chunks).toHaveLength(0);
  });
});
