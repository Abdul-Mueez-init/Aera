/**
 * Phase 3.4, Batch A - GET /api/v1/reports/agent-proof (route and roles).
 *
 * The numbers themselves are proven in agent-proof.service.test.ts; this file
 * proves the door: OWNER only (dispatcher and technician 403, anonymous 401,
 * and a refused caller learns nothing about money), the `days` allowlist and
 * default are the same as owner-summary, one company's owner never sees
 * another company's numbers, the response carries no customer details, and a
 * cancelled company can still read.
 *
 * Fixtures are written directly with Prisma, like owner-summary.test.ts.
 */
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { issueAgentCredential } from "../src/modules/agent/agent.credentials.js";
import { prisma } from "../src/db/prisma.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const app = buildApp();
const DAY_MS = 24 * 60 * 60 * 1000;
let sequence = 1;

function uniqueSuffix(label: string) {
  return `${label}-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
}

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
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
  await prisma.company.update({
    where: { id: companyId },
    data: { timezone: "UTC", defaultCurrency: "USD" },
  });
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

/**
 * One agent-taken request, with a completed job and a paid invoice when
 * `paidMinor` is given. The customer has a recognisable name and phone so the
 * test can prove they never appear in the response.
 */
async function seedAgentRequest(
  companyId: string,
  options: { triage: string; paidMinor?: bigint },
) {
  const credential = await issueAgentCredential({
    companyId,
    label: uniqueSuffix("proof-route"),
  });
  const customer = await prisma.customer.create({
    data: {
      companyId,
      firstName: "Zelda",
      lastName: "Quillfeather",
      phone: "+15559876543",
    },
  });
  const address = await prisma.serviceAddress.create({
    data: {
      companyId,
      customerId: customer.id,
      label: "Home",
      line1: "77 Quillfeather Lane",
      city: "Austin",
      countryCode: "US",
    },
  });
  const created = await prisma.serviceRequest.create({
    data: {
      companyId,
      customerId: customer.id,
      serviceAddressId: address.id,
      requestNumber: sequence++,
      title: "No cooling",
      description: "AC blows warm air",
      serviceCategory: "AC repair",
      source: "PHONE",
    },
  });
  await prisma.agentAction.create({
    data: {
      companyId,
      credentialId: credential.id,
      action: "CREATE_REQUEST",
      callId: uniqueSuffix("call"),
      customerId: customer.id,
      requestId: created.id,
      bodyFingerprint: uniqueSuffix("fp"),
      metadata: { triage: options.triage },
      createdAt: new Date(Date.now() - DAY_MS),
    },
  });
  if (options.paidMinor !== undefined) {
    const job = await prisma.job.create({
      data: {
        companyId,
        customerId: customer.id,
        serviceAddressId: address.id,
        serviceRequestId: created.id,
        jobNumber: sequence++,
        serviceType: "AC repair",
        problemDescription: "No cooling",
        status: "COMPLETED",
        completedAt: new Date(),
      },
    });
    const invoice = await prisma.invoice.create({
      data: {
        companyId,
        customerId: customer.id,
        jobId: job.id,
        invoiceNumber: `INV-${sequence++}-${uniqueSuffix("n")}`,
        status: "PAID",
        subtotalMinor: options.paidMinor,
        totalMinor: options.paidMinor,
        amountPaidMinor: options.paidMinor,
        balanceDueMinor: 0n,
        currency: "USD",
      },
    });
    await prisma.payment.create({
      data: {
        companyId,
        invoiceId: invoice.id,
        amountMinor: options.paidMinor,
        currency: "USD",
        method: "CASH",
        idempotencyKey: uniqueSuffix("pay"),
      },
    });
  }
}

function proof(token: string, query = "") {
  return request(app)
    .get(`/api/v1/reports/agent-proof${query}`)
    .set(bearer(token));
}

describe("GET /api/v1/reports/agent-proof", () => {
  it("is OWNER only and tells a refused caller nothing", async () => {
    const owner = await registerOwner("proof-roles");
    await seedAgentRequest(owner.companyId, {
      triage: "NORMAL",
      paidMinor: 123_45n,
    });
    expect((await proof(owner.token)).status).toBe(200);

    for (const role of ["DISPATCHER", "TECHNICIAN"] as const) {
      const token = await inviteAndAccept(owner.token, role);
      const res = await proof(token);
      expect(res.status, role).toBe(403);
      expect(JSON.stringify(res.body), role).not.toContain("12345");
      expect(res.body.data, role).toBeUndefined();
    }

    const anonymous = await request(app).get("/api/v1/reports/agent-proof");
    expect(anonymous.status).toBe(401);
    const garbage = await proof("not-a-token");
    expect(garbage.status).toBe(401);
  });

  it("defaults to 30 days and accepts only the listed days values", async () => {
    const owner = await registerOwner("proof-days");
    const fallback = await proof(owner.token);
    expect(fallback.status).toBe(200);
    expect(fallback.body.data.period.days).toBe(30);

    for (const days of ["1", "3", "7", "30", "60", "90", "180", "365"]) {
      const res = await proof(owner.token, `?days=${days}`);
      expect(res.status, days).toBe(200);
      expect(res.body.data.period.days).toBe(Number(days));
    }
    for (const query of [
      "days=",
      "days=0",
      "days=2",
      "days=07",
      "days=3e1",
      "days=abc",
      "days=7&days=30",
    ]) {
      const res = await proof(owner.token, `?${query}`);
      expect(res.status, query).toBe(422);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }
  });

  it("gives an empty shop plain zeros", async () => {
    const owner = await registerOwner("proof-empty-route");
    const res = await proof(owner.token);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      currency: "USD",
      hasEverTakenRequest: false,
      requestsTakenByAi: 0,
      byTriage: { safety: 0, urgent: 0, normal: 0, notRecorded: 0 },
      requestsConverted: 0,
      jobsCompleted: 0,
      collected: {
        amountMinor: "0",
        paymentsCount: 0,
        excludedOtherCurrencyCount: 0,
      },
    });
  });

  it("shows each owner only their own company's numbers", async () => {
    const mine = await registerOwner("proof-tenant-mine");
    const theirs = await registerOwner("proof-tenant-theirs");
    await seedAgentRequest(mine.companyId, {
      triage: "NORMAL",
      paidMinor: 10_00n,
    });
    await seedAgentRequest(theirs.companyId, {
      triage: "SAFETY",
      paidMinor: 99_00n,
    });
    await seedAgentRequest(theirs.companyId, { triage: "URGENT" });

    const mineRes = await proof(mine.token);
    expect(mineRes.status).toBe(200);
    expect(mineRes.body.data).toMatchObject({
      requestsTakenByAi: 1,
      byTriage: { safety: 0, urgent: 0, normal: 1, notRecorded: 0 },
      requestsConverted: 1,
      jobsCompleted: 1,
      collected: { amountMinor: "1000", paymentsCount: 1 },
    });

    const theirsRes = await proof(theirs.token);
    expect(theirsRes.body.data).toMatchObject({
      requestsTakenByAi: 2,
      byTriage: { safety: 1, urgent: 1, normal: 0, notRecorded: 0 },
      requestsConverted: 1,
      collected: { amountMinor: "9900" },
    });
  });

  it("returns only the settled fields and no customer details", async () => {
    const owner = await registerOwner("proof-shape");
    await seedAgentRequest(owner.companyId, {
      triage: "URGENT",
      paidMinor: 50_00n,
    });
    const res = await proof(owner.token);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.data).sort()).toEqual(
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
    const text = JSON.stringify(res.body);
    for (const secret of [
      "Zelda",
      "Quillfeather",
      "5559876543",
      "No cooling",
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it("still reads for a cancelled company", async () => {
    const owner = await registerOwner("proof-cancelled-route");
    await seedAgentRequest(owner.companyId, {
      triage: "NORMAL",
      paidMinor: 20_00n,
    });
    await prisma.company.update({
      where: { id: owner.companyId },
      data: { cancelledAt: new Date() },
    });
    const res = await proof(owner.token);
    expect(res.status).toBe(200);
    expect(res.body.data.requestsTakenByAi).toBe(1);
    expect(res.body.data.collected.amountMinor).toBe("2000");
  });
});
