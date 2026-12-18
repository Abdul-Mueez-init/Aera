/**
 * Task 2.2b (Patch A) - cancelling a company makes it READ-ONLY.
 *
 * Proves: reads still pass, every write is 403 COMPANY_CANCELLED, export
 * still works, only the OWNER (with the right password) can cancel, a second
 * cancel is safe, the owner can reopen within 30 days and not after, and no
 * data is ever deleted. Portal, login, refresh and invitation gates are
 * Patch B and are not covered here.
 */
import request from "supertest";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { prisma } from "../src/db/prisma.js";

const app = buildApp();
const PASSWORD = "correct-horse-battery-staple";
const DAY_MS = 24 * 60 * 60 * 1000;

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
      password: PASSWORD,
      firstName: "Owner",
      lastName: label,
      companyName: `Company ${suffix}`,
    });
  expect(res.status).toBe(201);
  return {
    token: res.body.data.accessToken as string,
    companyId: res.body.data.company.id as string,
    userId: res.body.data.user.id as string,
  };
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

function createCustomer(token: string, firstName = "Sarah") {
  return request(app)
    .post("/api/v1/customers")
    .set(bearer(token))
    .send({ firstName, lastName: "Khan" });
}

function cancel(token: string, password: string = PASSWORD) {
  return request(app)
    .post("/api/v1/companies/current/cancel")
    .set(bearer(token))
    .send({ password });
}

function reactivate(token: string) {
  return request(app)
    .post("/api/v1/companies/current/reactivate")
    .set(bearer(token))
    .send({});
}

async function events(companyId: string) {
  return prisma.companyLifecycleEvent.findMany({
    where: { companyId },
    orderBy: { createdAt: "asc" },
  });
}

describe("cancelling a company", () => {
  it("cancels with the right password: read-only, nothing deleted, sessions kept", async () => {
    const owner = await registerOwner("cancel");
    const customer = await createCustomer(owner.token);
    expect(customer.status).toBe(201);

    const res = await cancel(owner.token);

    expect(res.status).toBe(200);
    expect(res.body.data.alreadyCancelled).toBe(false);
    const cancelledAt = new Date(res.body.data.cancelledAt);
    expect(
      new Date(res.body.data.reactivateUntil).getTime() - cancelledAt.getTime(),
    ).toBe(30 * DAY_MS);

    const company = await prisma.company.findUniqueOrThrow({
      where: { id: owner.companyId },
    });
    expect(company.cancelledAt?.toISOString()).toBe(cancelledAt.toISOString());

    // Audit: who and when, exactly once.
    const log = await events(owner.companyId);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      type: "CANCELLED",
      actorUserId: owner.userId,
    });

    // Data is still in the database and the owner's session still works.
    expect(
      await prisma.customer.count({ where: { companyId: owner.companyId } }),
    ).toBe(1);
    const sessions = await prisma.refreshSession.count({
      where: { companyId: owner.companyId, revokedAt: null },
    });
    expect(sessions).toBeGreaterThan(0);
  });

  it("keeps reads open and refuses every write with a plain 403", async () => {
    const owner = await registerOwner("readonly");
    const dispatcher = await inviteAndAccept(owner.token, "DISPATCHER");
    const technician = await inviteAndAccept(owner.token, "TECHNICIAN");
    expect((await createCustomer(owner.token)).status).toBe(201);
    expect((await cancel(owner.token)).status).toBe(200);

    for (const token of [owner.token, dispatcher, technician]) {
      expect(
        (await request(app).get("/api/v1/auth/me").set(bearer(token))).status,
      ).toBe(200);
    }
    for (const token of [owner.token, dispatcher]) {
      const list = await request(app)
        .get("/api/v1/customers")
        .set(bearer(token));
      expect(list.status).toBe(200);
      expect(JSON.stringify(list.body)).toContain("Sarah");
      expect(
        (await request(app).get("/api/v1/companies/current").set(bearer(token)))
          .status,
      ).toBe(200);
    }

    // Writes: every role, POST and PATCH, same answer.
    for (const token of [owner.token, dispatcher, technician]) {
      const write = await createCustomer(token, "Blocked");
      expect(write.status).toBe(403);
      expect(write.body.error.code).toBe("COMPANY_CANCELLED");
      expect(write.body.error.message).toMatch(/cancelled/i);
      expect(write.body.error.message).toMatch(/export your data/i);
    }
    const patch = await request(app)
      .patch("/api/v1/companies/current")
      .set(bearer(owner.token))
      .send({ name: "Renamed" });
    expect(patch.status).toBe(403);
    expect(patch.body.error.code).toBe("COMPANY_CANCELLED");

    expect(
      await prisma.customer.count({
        where: { companyId: owner.companyId, firstName: "Blocked" },
      }),
    ).toBe(0);
  });

  it("still exports everything after cancelling", async () => {
    const owner = await registerOwner("export");
    expect((await createCustomer(owner.token, "Exportable")).status).toBe(201);
    expect((await cancel(owner.token)).status).toBe(200);

    const res = await request(app)
      .get("/api/v1/exports/company-data")
      .set(bearer(owner.token))
      .buffer(true)
      .parse((response, callback) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (text += chunk));
        response.on("end", () => callback(null, text));
      });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.body).toContain("Exportable");
    expect(() => JSON.parse(res.body as string)).not.toThrow();
  });

  it("only the owner can cancel; dispatcher, technician and anonymous cannot", async () => {
    const owner = await registerOwner("nonowner");
    const dispatcher = await inviteAndAccept(owner.token, "DISPATCHER");
    const technician = await inviteAndAccept(owner.token, "TECHNICIAN");

    for (const token of [dispatcher, technician]) {
      const res = await cancel(token);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("AUTH_FORBIDDEN");
    }
    const anonymous = await request(app)
      .post("/api/v1/companies/current/cancel")
      .send({ password: PASSWORD });
    expect(anonymous.status).toBe(401);

    const company = await prisma.company.findUniqueOrThrow({
      where: { id: owner.companyId },
    });
    expect(company.cancelledAt).toBeNull();
    expect(await events(owner.companyId)).toHaveLength(0);
    expect((await createCustomer(owner.token)).status).toBe(201);
  });

  it("a second cancel is safe: same date, one audit event, also when parallel", async () => {
    const owner = await registerOwner("double");
    const first = await cancel(owner.token);
    expect(first.status).toBe(200);

    const second = await cancel(owner.token);
    expect(second.status).toBe(200);
    expect(second.body.data.alreadyCancelled).toBe(true);
    expect(second.body.data.cancelledAt).toBe(first.body.data.cancelledAt);
    expect(await events(owner.companyId)).toHaveLength(1);

    const racing = await registerOwner("race");
    const [a, b] = await Promise.all([
      cancel(racing.token),
      cancel(racing.token),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(
      [a, b].filter((r) => r.body.data.alreadyCancelled === false),
    ).toHaveLength(1);
    expect(await events(racing.companyId)).toHaveLength(1);
  });

  it("a wrong password is 403 PASSWORD_INCORRECT and changes nothing", async () => {
    const owner = await registerOwner("wrongpw");

    const wrong = await cancel(owner.token, "not-the-password");
    expect(wrong.status).toBe(403);
    expect(wrong.body.error.code).toBe("PASSWORD_INCORRECT");
    expect(wrong.body.error.message).toMatch(/password/i);

    const missing = await request(app)
      .post("/api/v1/companies/current/cancel")
      .set(bearer(owner.token))
      .send({});
    expect(missing.status).toBe(422);

    const company = await prisma.company.findUniqueOrThrow({
      where: { id: owner.companyId },
    });
    expect(company.cancelledAt).toBeNull();
    expect(await events(owner.companyId)).toHaveLength(0);
    // The session itself is untouched (a wrong password is not a logout).
    expect(
      (await request(app).get("/api/v1/auth/me").set(bearer(owner.token)))
        .status,
    ).toBe(200);
  });

  it("limits wrong-password guesses per user, but never the right password's first try", async () => {
    const owner = await registerOwner("limit");
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await cancel(owner.token, `guess-${attempt}`)).status).toBe(403);
    }
    const blocked = await cancel(owner.token, PASSWORD);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("RATE_LIMITED");
    const company = await prisma.company.findUniqueOrThrow({
      where: { id: owner.companyId },
    });
    expect(company.cancelledAt).toBeNull();

    // Another owner is not affected by this user's failures.
    const other = await registerOwner("limit-other");
    expect((await cancel(other.token)).status).toBe(200);
  });

  it("does not touch another company", async () => {
    const cancelled = await registerOwner("iso-a");
    const live = await registerOwner("iso-b");
    expect((await cancel(cancelled.token)).status).toBe(200);
    expect((await createCustomer(live.token)).status).toBe(201);
  });
});

describe("reopening a cancelled company", () => {
  it("within 30 days the owner reopens it and writes work again", async () => {
    const owner = await registerOwner("reopen");
    expect((await cancel(owner.token)).status).toBe(200);
    expect((await createCustomer(owner.token)).status).toBe(403);

    const res = await reactivate(owner.token);
    expect(res.status).toBe(200);
    expect(res.body.data.reactivated).toBe(true);

    expect((await createCustomer(owner.token)).status).toBe(201);
    const log = await events(owner.companyId);
    expect(log.map((event) => event.type)).toEqual([
      "CANCELLED",
      "REACTIVATED",
    ]);
    expect(log[1]?.actorUserId).toBe(owner.userId);

    // Cancelling again after a reopen starts a fresh cycle.
    expect((await cancel(owner.token)).body.data.alreadyCancelled).toBe(false);
  });

  it("still works on day 29, and is support-only after day 30", async () => {
    const day29 = await registerOwner("day29");
    expect((await cancel(day29.token)).status).toBe(200);
    await prisma.company.update({
      where: { id: day29.companyId },
      data: { cancelledAt: new Date(Date.now() - 29 * DAY_MS) },
    });
    expect((await reactivate(day29.token)).status).toBe(200);
    expect((await createCustomer(day29.token)).status).toBe(201);

    const day31 = await registerOwner("day31");
    expect((await cancel(day31.token)).status).toBe(200);
    await prisma.company.update({
      where: { id: day31.companyId },
      data: { cancelledAt: new Date(Date.now() - 31 * DAY_MS) },
    });
    const late = await reactivate(day31.token);
    expect(late.status).toBe(403);
    expect(late.body.error.code).toBe("REACTIVATION_WINDOW_ENDED");
    expect(late.body.error.message).toMatch(/support/i);
    expect(late.body.error.message).toMatch(/data is kept/i);

    const company = await prisma.company.findUniqueOrThrow({
      where: { id: day31.companyId },
    });
    expect(company.cancelledAt).not.toBeNull();
    expect((await createCustomer(day31.token)).status).toBe(403);
    expect(
      await prisma.customer.count({ where: { companyId: day31.companyId } }),
    ).toBe(0);
    // Reading and exporting still work after the window.
    expect(
      (await request(app).get("/api/v1/customers").set(bearer(day31.token)))
        .status,
    ).toBe(200);
  });

  it("only the owner can reopen, and reopening an active company does nothing", async () => {
    const owner = await registerOwner("reopen-auth");
    const dispatcher = await inviteAndAccept(owner.token, "DISPATCHER");
    expect((await cancel(owner.token)).status).toBe(200);

    const denied = await reactivate(dispatcher);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("AUTH_FORBIDDEN");
    expect((await createCustomer(owner.token)).status).toBe(403);

    expect((await reactivate(owner.token)).status).toBe(200);
    const again = await reactivate(owner.token);
    expect(again.status).toBe(200);
    expect(again.body.data.reactivated).toBe(false);
    expect(
      (await events(owner.companyId)).filter((e) => e.type === "REACTIVATED"),
    ).toHaveLength(1);
  });
});
