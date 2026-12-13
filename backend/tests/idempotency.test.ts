/**
 * Task 1.13a — client idempotency keys for job execution writes
 * (common/idempotency/idempotency.middleware.ts).
 */
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import {
  CLAIM_LEASE_MS,
  deleteExpiredIdempotencyKeys,
} from "../src/common/idempotency/idempotency.middleware.js";
import { supabaseStorageAdapter } from "../src/common/storage/supabase-storage.adapter.js";
import { env } from "../src/config/env.js";
import { prisma } from "../src/db/prisma.js";
import { deriveHandshakeCode } from "../src/modules/portal/portal.tokens.js";

const app = buildApp();
const createdCompanyIds: string[] = [];

afterAll(async () => {
  vi.restoreAllMocks();
  // Equipment -> customer/address links are ON DELETE RESTRICT.
  await prisma.equipment.deleteMany({
    where: { companyId: { in: createdCompanyIds } },
  });
});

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
  createdCompanyIds.push(res.body.data.company.id as string);
  return {
    accessToken: res.body.data.accessToken as string,
    companyId: res.body.data.company.id as string,
  };
}

async function inviteAndAccept(
  ownerAccessToken: string,
  role: "DISPATCHER" | "TECHNICIAN",
  label: string,
) {
  const email = `${role.toLowerCase()}-${uniqueSuffix(label)}@example.com`;
  const invite = await request(app)
    .post("/api/v1/companies/current/invitations")
    .set(bearer(ownerAccessToken))
    .send({ email, firstName: label, lastName: "User", role });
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
  return {
    accessToken: accept.body.data.accessToken as string,
    userId: user.id,
  };
}

async function createCustomerWithAddress(
  accessToken: string,
  firstName: string,
) {
  const customer = await request(app)
    .post("/api/v1/customers")
    .set(bearer(accessToken))
    .send({ firstName, lastName: "Customer" });
  expect(customer.status).toBe(201);
  const customerId = customer.body.data.id as string;

  const serviceAddressId = await addAddress(accessToken, customerId, "Home");
  return { customerId, serviceAddressId };
}

async function addAddress(
  accessToken: string,
  customerId: string,
  label: string,
) {
  const address = await request(app)
    .post(`/api/v1/customers/${customerId}/addresses`)
    .set(bearer(accessToken))
    .send({ label, line1: "1 Main St", city: "Austin", countryCode: "US" });
  expect(address.status).toBe(201);
  return address.body.data.id as string;
}

async function createJob(
  ownerAccessToken: string,
  target: { customerId: string; serviceAddressId: string },
  technicianId?: string,
) {
  const res = await request(app)
    .post("/api/v1/jobs")
    .set(bearer(ownerAccessToken))
    .send({
      ...target,
      serviceType: "AC repair",
      problemDescription: "No cooling",
    });
  expect(res.status).toBe(201);
  const jobId = res.body.data.id as string;
  if (technicianId) {
    await prisma.job.update({
      where: { id: jobId },
      data: { assignedTechnicianId: technicianId },
    });
  }
  return jobId;
}

type Member = Awaited<ReturnType<typeof inviteAndAccept>>;
type Owner = Awaited<ReturnType<typeof registerOwner>>;

function post(token: string, path: string, body: object, key?: string) {
  const req = request(app).post(`/api/v1/jobs/${path}`).set(bearer(token));
  if (key) req.set("Idempotency-Key", key);
  return req.send(body);
}

const note = { body: "Replaced the capacitor" };
const part = {
  name: "Capacitor",
  quantity: 1,
  unitPriceMinor: 2500,
  currency: "USD",
};

describe("job execution writes — Idempotency-Key", () => {
  let ownerA: Owner;
  let ownerB: Owner;
  let techA: Member;
  let otherTechA: Member;
  let target: { customerId: string; serviceAddressId: string };
  let targetB: { customerId: string; serviceAddressId: string };

  beforeAll(async () => {
    ownerA = await registerOwner("idem-a");
    ownerB = await registerOwner("idem-b");
    techA = await inviteAndAccept(ownerA.accessToken, "TECHNICIAN", "tech");
    otherTechA = await inviteAndAccept(
      ownerA.accessToken,
      "TECHNICIAN",
      "other",
    );
    target = await createCustomerWithAddress(ownerA.accessToken, "Pat");
    targetB = await createCustomerWithAddress(ownerB.accessToken, "Sam");
  });

  async function activeJob(
    status: "SCHEDULED" | "IN_PROGRESS" = "IN_PROGRESS",
  ) {
    const jobId = await createJob(ownerA.accessToken, target, techA.userId);
    await prisma.job.update({ where: { id: jobId }, data: { status } });
    return jobId;
  }

  const countNotes = (jobId: string) =>
    prisma.jobNote.count({ where: { jobId } });

  const writes = [
    {
      name: "note",
      path: "notes",
      body: note,
      status: 201,
      count: countNotes,
    },
    {
      name: "part",
      path: "parts",
      body: part,
      status: 201,
      count: (jobId: string) => prisma.jobPart.count({ where: { jobId } }),
    },
    {
      name: "finding",
      path: "findings",
      body: { summary: "Weak capacitor" },
      status: 201,
      count: (jobId: string) => prisma.jobFinding.count({ where: { jobId } }),
    },
    {
      name: "status transition",
      path: "status",
      body: { status: "WAITING_PARTS" },
      status: 200,
      count: (jobId: string) =>
        prisma.jobStatusHistory.count({
          where: { jobId, toStatus: "WAITING_PARTS" },
        }),
    },
    {
      name: "completion",
      path: "complete",
      body: { summary: "All done" },
      status: 200,
      count: (jobId: string) =>
        prisma.jobStatusHistory.count({
          where: { jobId, toStatus: "COMPLETED" },
        }),
    },
    {
      name: "equipment",
      path: "equipment",
      body: { type: "AC", make: "Carrier", model: "24ACC636" },
      status: 201,
      // Units hang off the address, not the job.
      count: () =>
        prisma.equipment.count({
          where: { serviceAddressId: target.serviceAddressId },
        }),
    },
  ];

  it.each(writes)(
    "replays a $name without repeating the write",
    async ({ path, body, status, count }) => {
      const jobId = await activeJob();
      const before = await count(jobId);
      const key = randomUUID();

      const first = await post(
        techA.accessToken,
        `${jobId}/${path}`,
        body,
        key,
      );
      const replay = await post(
        techA.accessToken,
        `${jobId}/${path}`,
        body,
        key,
      );

      expect(first.status).toBe(status);
      expect(replay.status).toBe(status);
      expect(replay.text).toBe(first.text);
      expect(await count(jobId)).toBe(before + 1);
    },
  );

  it("replays a photo confirm instead of answering already-confirmed", async () => {
    const jobId = await activeJob();
    const objectKey = `companies/${ownerA.companyId}/jobs/${jobId}/${randomUUID()}.jpg`;
    await prisma.presignedUpload.create({
      data: {
        companyId: ownerA.companyId,
        jobId,
        userId: techA.userId,
        objectKey,
        mimeType: "image/jpeg",
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const verify = vi
      .spyOn(supabaseStorageAdapter, "verifyUpload")
      .mockResolvedValue({
        exists: true,
        mimeType: "image/jpeg",
        sizeBytes: 1234,
      });
    const body = { objectKey, mimeType: "image/jpeg", sizeBytes: 1234 };
    const key = randomUUID();

    const first = await post(techA.accessToken, `${jobId}/photos`, body, key);
    const replay = await post(techA.accessToken, `${jobId}/photos`, body, key);
    verify.mockRestore();

    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.text).toBe(first.text);
    expect(await prisma.jobPhoto.count({ where: { jobId } })).toBe(1);
  });

  async function enRouteJob() {
    const jobId = await activeJob("SCHEDULED");
    const res = await post(techA.accessToken, `${jobId}/status`, {
      status: "EN_ROUTE",
    });
    expect(res.status).toBe(200);
    const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
    const code = deriveHandshakeCode(
      env.PORTAL_CODE_SECRET ?? "",
      ownerA.companyId,
      jobId,
      job.handshakeVersion,
    );
    return { jobId, code };
  }

  it("counts a replayed wrong handshake code once, then replays the start", async () => {
    const { jobId, code } = await enRouteJob();
    const wrong = { code: code === "000000" ? "111111" : "000000" };
    const wrongKey = randomUUID();

    const bad = await post(
      techA.accessToken,
      `${jobId}/start`,
      wrong,
      wrongKey,
    );
    const badReplay = await post(
      techA.accessToken,
      `${jobId}/start`,
      wrong,
      wrongKey,
    );

    expect(bad.status).toBe(422);
    expect(badReplay.text).toBe(bad.text);
    const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.handshakeFailedAttempts).toBe(1);

    const key = randomUUID();
    const start = await post(
      techA.accessToken,
      `${jobId}/start`,
      { code },
      key,
    );
    const replay = await post(
      techA.accessToken,
      `${jobId}/start`,
      { code },
      key,
    );

    expect(start.status).toBe(200);
    expect(replay.text).toBe(start.text);
  });

  it("replays a staff override start", async () => {
    const { jobId } = await enRouteJob();
    const body = { reason: "Customer phone is off" };
    const key = randomUUID();
    const path = `${jobId}/start/override`;

    const first = await post(ownerA.accessToken, path, body, key);
    const replay = await post(ownerA.accessToken, path, body, key);

    expect(first.status).toBe(200);
    expect(replay.text).toBe(first.text);
  });

  it("rejects a key reused with another body, path or user", async () => {
    const jobId = await activeJob();
    const otherJobId = await activeJob();
    const key = randomUUID();
    await post(techA.accessToken, `${jobId}/notes`, note, key).expect(201);

    const reuses = [
      post(techA.accessToken, `${jobId}/notes`, { body: "Different" }, key),
      post(techA.accessToken, `${otherJobId}/notes`, note, key),
      post(ownerA.accessToken, `${jobId}/notes`, note, key),
    ];
    for (const res of await Promise.all(reuses)) {
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
    }
    expect(await countNotes(jobId)).toBe(1);
    expect(await countNotes(otherJobId)).toBe(0);
  });

  it("ignores JSON key order when comparing bodies", async () => {
    const jobId = await activeJob();
    const key = randomUUID();
    const reordered = Object.fromEntries(Object.entries(part).reverse());

    await post(techA.accessToken, `${jobId}/parts`, part, key).expect(201);
    await post(techA.accessToken, `${jobId}/parts`, reordered, key).expect(201);

    expect(await prisma.jobPart.count({ where: { jobId } })).toBe(1);
  });

  it("behaves as before without the header", async () => {
    const jobId = await activeJob();

    await post(techA.accessToken, `${jobId}/notes`, note).expect(201);
    await post(techA.accessToken, `${jobId}/notes`, note).expect(201);

    expect(await countNotes(jobId)).toBe(2);
  });

  it("rejects a header that is not a UUID", async () => {
    const jobId = await activeJob();

    const res = await post(techA.accessToken, `${jobId}/notes`, note, "abc");

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
    expect(await countNotes(jobId)).toBe(0);
  });

  it("keeps the same key independent across companies", async () => {
    const jobId = await activeJob();
    const jobIdB = await createJob(ownerB.accessToken, targetB);
    const key = randomUUID();

    const a = await post(ownerA.accessToken, `${jobId}/notes`, note, key);
    const b = await post(ownerB.accessToken, `${jobIdB}/notes`, note, key);

    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.body.data.id).not.toBe(a.body.data.id);
    expect(await countNotes(jobIdB)).toBe(1);
  });

  it("runs once when the same key arrives while the first is still running", async () => {
    const jobId = await activeJob();
    const key = randomUUID();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const create = prisma.jobNote.create.bind(prisma.jobNote);
    const spy = vi
      .spyOn(prisma.jobNote, "create")
      .mockImplementationOnce((async (args: Parameters<typeof create>[0]) => {
        await gate;
        return create(args);
      }) as unknown as typeof prisma.jobNote.create);

    // supertest only sends once `then` is called.
    const first = post(techA.accessToken, `${jobId}/notes`, note, key).then(
      (res) => res,
    );
    await vi.waitFor(() => expect(spy).toHaveBeenCalled(), { timeout: 30000 });
    const second = await post(techA.accessToken, `${jobId}/notes`, note, key);
    release();

    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe("IDEMPOTENCY_KEY_IN_PROGRESS");
    expect((await first).status).toBe(201);
    expect(await countNotes(jobId)).toBe(1);
    spy.mockRestore();
  });

  it("creates one row for a burst of identical requests", async () => {
    const jobId = await activeJob();
    const key = randomUUID();

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        post(techA.accessToken, `${jobId}/parts`, part, key),
      ),
    );

    expect(results.filter((r) => r.status === 201).length).toBeGreaterThan(0);
    expect(results.every((r) => [201, 409].includes(r.status))).toBe(true);
    expect(await prisma.jobPart.count({ where: { jobId } })).toBe(1);
  });

  it("does not store a 5xx, so the retry executes", async () => {
    const jobId = await activeJob();
    const key = randomUUID();
    const spy = vi
      .spyOn(prisma.jobNote, "create")
      .mockRejectedValueOnce(new Error("simulated database outage"));

    const failed = await post(techA.accessToken, `${jobId}/notes`, note, key);
    const retry = await post(techA.accessToken, `${jobId}/notes`, note, key);
    spy.mockRestore();

    expect(failed.status).toBe(500);
    expect(retry.status).toBe(201);
    expect(await countNotes(jobId)).toBe(1);
  });

  it("does not store a state-dependent 422", async () => {
    const jobId = await activeJob("SCHEDULED");
    const key = randomUUID();
    const body = { summary: "Weak capacitor" };

    const early = await post(techA.accessToken, `${jobId}/findings`, body, key);
    await prisma.job.update({
      where: { id: jobId },
      data: { status: "IN_PROGRESS" },
    });
    const later = await post(techA.accessToken, `${jobId}/findings`, body, key);

    expect(early.body.error.code).toBe("JOB_FINDING_NOT_ALLOWED");
    expect(later.status).toBe(201);
  });

  it("stores a schema validation failure", async () => {
    const jobId = await activeJob();
    const key = randomUUID();

    const first = await post(techA.accessToken, `${jobId}/notes`, {}, key);
    const replay = await post(techA.accessToken, `${jobId}/notes`, {}, key);

    expect(first.status).toBe(422);
    expect(replay.text).toBe(first.text);
    expect(
      await prisma.idempotencyKey.count({
        where: { companyId: ownerA.companyId, key, responseStatus: 422 },
      }),
    ).toBe(1);
  });

  it("takes over an unfinished claim only after its lease", async () => {
    const jobId = await activeJob();
    const key = randomUUID();
    await post(techA.accessToken, `${jobId}/notes`, note, key).expect(201);
    const where = { companyId_key: { companyId: ownerA.companyId, key } };
    // As if the process had died before recording the response.
    await prisma.idempotencyKey.update({
      where,
      data: { responseStatus: null, responseBody: null },
    });

    await post(techA.accessToken, `${jobId}/notes`, note, key).expect(409);
    await prisma.idempotencyKey.update({
      where,
      data: { claimedAt: new Date(Date.now() - CLAIM_LEASE_MS - 1000) },
    });
    await post(techA.accessToken, `${jobId}/notes`, note, key).expect(201);

    // The documented limit: the first write had committed, so there are two.
    expect(await countNotes(jobId)).toBe(2);
  });

  it("forgets expired keys and can delete them", async () => {
    const jobId = await activeJob();
    const key = randomUUID();
    const expire = () =>
      prisma.idempotencyKey.updateMany({
        where: { companyId: ownerA.companyId, key },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });

    await post(techA.accessToken, `${jobId}/notes`, note, key).expect(201);
    await expire();
    await post(techA.accessToken, `${jobId}/notes`, note, key).expect(201);
    expect(await countNotes(jobId)).toBe(2);

    await expire();
    expect(await deleteExpiredIdempotencyKeys()).toBeGreaterThanOrEqual(1);
    expect(await prisma.idempotencyKey.count({ where: { key } })).toBe(0);
  });

  it("refuses a replay once the technician is taken off the job", async () => {
    const jobId = await activeJob();
    const key = randomUUID();
    await post(techA.accessToken, `${jobId}/notes`, note, key).expect(201);
    await prisma.job.update({
      where: { id: jobId },
      data: { assignedTechnicianId: otherTechA.userId },
    });

    const replay = await post(techA.accessToken, `${jobId}/notes`, note, key);

    expect(replay.status).toBe(403);
    expect(await countNotes(jobId)).toBe(1);
  });

  it("refuses a replay after the caller is demoted or suspended", async () => {
    const dispatcher = await inviteAndAccept(
      ownerA.accessToken,
      "DISPATCHER",
      "disp",
    );
    const jobId = await activeJob();
    const key = randomUUID();
    const path = `${jobId}/notes`;
    await post(dispatcher.accessToken, path, note, key).expect(201);
    const membership = { userId: dispatcher.userId };

    await prisma.companyMember.updateMany({
      where: membership,
      data: { role: "TECHNICIAN" },
    });
    const demoted = await post(dispatcher.accessToken, path, note, key);
    await prisma.companyMember.updateMany({
      where: membership,
      data: { status: "SUSPENDED" },
    });
    const suspended = await post(dispatcher.accessToken, path, note, key);

    expect(demoted.status).toBe(403);
    expect(demoted.body.error.code).toBe("AUTH_FORBIDDEN");
    expect(suspended.body.error.code).toBe("AUTH_MEMBERSHIP_SUSPENDED");
    expect(await countNotes(jobId)).toBe(1);
  });
});
