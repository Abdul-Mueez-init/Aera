/**
 * Task 2.2b (Patch B) - the remaining gates around a cancelled (read-only)
 * company.
 *
 * Proves: refresh keeps a cancelled company's sign-in alive; login with
 * several companies prefers a live one and falls back to a cancelled one;
 * an invitation cannot join a cancelled company (and works again once it
 * reopens); the customer portal shows the existing 410 closed screen while
 * cancelled without burning links or revoking sessions, and reopening
 * restores them; /auth/me, login and refresh report cancelledAt and the
 * reopen deadline and nothing secret.
 *
 * Patch A's own behaviour (cancel/reactivate/read-only gate) is covered in
 * company-cancellation.test.ts and is only used here as the way to get a
 * company into the cancelled state.
 */
import request from "supertest";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { prisma } from "../src/db/prisma.js";
import {
  generateToken,
  hashToken,
} from "../src/modules/portal/portal.tokens.js";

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
  const email = `owner-${suffix}@example.com`;
  const res = await request(app)
    .post("/api/v1/auth/register")
    .send({
      email,
      password: PASSWORD,
      firstName: "Owner",
      lastName: label,
      companyName: `Company ${suffix}`,
    });
  expect(res.status).toBe(201);
  return {
    email,
    token: res.body.data.accessToken as string,
    refreshToken: res.body.data.refreshToken as string,
    companyId: res.body.data.company.id as string,
    userId: res.body.data.user.id as string,
  };
}

function cancel(token: string) {
  return request(app)
    .post("/api/v1/companies/current/cancel")
    .set(bearer(token))
    .send({ password: PASSWORD });
}

function reactivate(token: string) {
  return request(app)
    .post("/api/v1/companies/current/reactivate")
    .set(bearer(token))
    .send({});
}

function login(email: string) {
  return request(app)
    .post("/api/v1/auth/login")
    .send({ email, password: PASSWORD });
}

function createCustomer(token: string) {
  return request(app)
    .post("/api/v1/customers")
    .set(bearer(token))
    .send({ firstName: "Sarah", lastName: "Khan" });
}

/** The exact keys a client may see about a company: nothing else. */
const COMPANY_KEYS = [
  "cancelledAt",
  "id",
  "name",
  "onboardingComplete",
  "reactivateUntil",
  "slug",
];

describe("refresh keeps a cancelled company's sign-in alive", () => {
  it("rotates the refresh token, reports the cancellation, stays read-only, and logs out", async () => {
    const owner = await registerOwner("refresh");
    const cancelled = await cancel(owner.token);
    expect(cancelled.status).toBe(200);

    const refreshed = await request(app)
      .post("/api/v1/auth/refresh")
      .send({ refreshToken: owner.refreshToken });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.data.refreshToken).not.toBe(owner.refreshToken);
    expect(refreshed.body.data.company.id).toBe(owner.companyId);
    expect(Object.keys(refreshed.body.data.company).sort()).toEqual(
      COMPANY_KEYS,
    );
    expect(refreshed.body.data.company.cancelledAt).toBe(
      cancelled.body.data.cancelledAt,
    );
    expect(refreshed.body.data.company.reactivateUntil).toBe(
      cancelled.body.data.reactivateUntil,
    );

    // The new access token reads, but the read-only gate still refuses writes.
    const newToken = refreshed.body.data.accessToken as string;
    const read = await request(app)
      .get("/api/v1/customers")
      .set(bearer(newToken));
    expect(read.status).toBe(200);
    const write = await createCustomer(newToken);
    expect(write.status).toBe(403);
    expect(write.body.error.code).toBe("COMPANY_CANCELLED");

    // The rotated token keeps rotating: the session does not die on day 2.
    const again = await request(app)
      .post("/api/v1/auth/refresh")
      .send({ refreshToken: refreshed.body.data.refreshToken });
    expect(again.status).toBe(200);

    // Signing out of a cancelled company works too.
    const logout = await request(app)
      .post("/api/v1/auth/logout")
      .set(bearer(again.body.data.accessToken))
      .send({ refreshToken: again.body.data.refreshToken });
    expect(logout.status).toBe(204);
    const afterLogout = await request(app)
      .post("/api/v1/auth/refresh")
      .send({ refreshToken: again.body.data.refreshToken });
    expect(afterLogout.status).toBe(401);
  });

  it("an active company reports null for both fields", async () => {
    const owner = await registerOwner("refresh-active");
    const refreshed = await request(app)
      .post("/api/v1/auth/refresh")
      .send({ refreshToken: owner.refreshToken });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.data.company.cancelledAt).toBeNull();
    expect(refreshed.body.data.company.reactivateUntil).toBeNull();
  });
});

describe("login with several companies", () => {
  /** A second company that the same user belongs to, created after the first. */
  async function addSecondCompany(userId: string, cancelledAt: Date | null) {
    const suffix = uniqueSuffix("second");
    const company = await prisma.company.create({
      data: { name: `Second ${suffix}`, slug: `second-${suffix}`, cancelledAt },
    });
    await prisma.companyMember.create({
      data: {
        companyId: company.id,
        userId,
        role: "OWNER",
        status: "ACTIVE",
        createdAt: new Date(Date.now() + 1000),
      },
    });
    return company;
  }

  it("picks the live company even when the older one is cancelled", async () => {
    const owner = await registerOwner("multi-a");
    const second = await addSecondCompany(owner.userId, null);
    expect((await cancel(owner.token)).status).toBe(200);

    const res = await login(owner.email);

    expect(res.status).toBe(200);
    expect(res.body.data.company.id).toBe(second.id);
    expect(res.body.data.company.cancelledAt).toBeNull();
    expect(res.body.data.company.reactivateUntil).toBeNull();
    // A live company means writes work with this session.
    const write = await createCustomer(res.body.data.accessToken);
    expect(write.status).toBe(201);
  });

  it("keeps the oldest company when it is live (behaviour unchanged)", async () => {
    const owner = await registerOwner("multi-b");
    await addSecondCompany(owner.userId, new Date());

    const res = await login(owner.email);

    expect(res.status).toBe(200);
    expect(res.body.data.company.id).toBe(owner.companyId);
    expect(res.body.data.company.cancelledAt).toBeNull();
  });

  it("falls back to the oldest cancelled company when every company is cancelled", async () => {
    const owner = await registerOwner("multi-c");
    await addSecondCompany(owner.userId, new Date());
    const cancelled = await cancel(owner.token);
    expect(cancelled.status).toBe(200);

    const res = await login(owner.email);

    expect(res.status).toBe(200);
    expect(res.body.data.company.id).toBe(owner.companyId);
    expect(res.body.data.company.cancelledAt).toBe(
      cancelled.body.data.cancelledAt,
    );
    expect(
      new Date(res.body.data.company.reactivateUntil).getTime() -
        new Date(res.body.data.company.cancelledAt).getTime(),
    ).toBe(30 * DAY_MS);
    expect(Object.keys(res.body.data.company).sort()).toEqual(COMPANY_KEYS);

    // Read-only sign-in: /auth/me works and says so, writes are refused.
    const me = await request(app)
      .get("/api/v1/auth/me")
      .set(bearer(res.body.data.accessToken));
    expect(me.status).toBe(200);
    expect(me.body.data.company.cancelledAt).toBe(
      cancelled.body.data.cancelledAt,
    );
    expect(me.body.data.company.reactivateUntil).toBe(
      cancelled.body.data.reactivateUntil,
    );
    expect(Object.keys(me.body.data.company).sort()).toEqual(COMPANY_KEYS);
    const write = await createCustomer(res.body.data.accessToken);
    expect(write.status).toBe(403);
    expect(write.body.error.code).toBe("COMPANY_CANCELLED");
  });

  it("an active company's login and /auth/me report null for both fields", async () => {
    const owner = await registerOwner("multi-d");
    const res = await login(owner.email);
    expect(res.status).toBe(200);
    expect(res.body.data.company.cancelledAt).toBeNull();
    expect(res.body.data.company.reactivateUntil).toBeNull();
    const me = await request(app)
      .get("/api/v1/auth/me")
      .set(bearer(res.body.data.accessToken));
    expect(me.status).toBe(200);
    expect(me.body.data.company.cancelledAt).toBeNull();
    expect(me.body.data.company.reactivateUntil).toBeNull();
    expect(Object.keys(me.body.data.company).sort()).toEqual(COMPANY_KEYS);
  });
});

describe("accepting an invitation to a cancelled company", () => {
  async function invite(ownerToken: string) {
    const email = `tech-${uniqueSuffix("inv")}@example.com`;
    const res = await request(app)
      .post("/api/v1/companies/current/invitations")
      .set(bearer(ownerToken))
      .send({
        email,
        firstName: "Team",
        lastName: "User",
        role: "TECHNICIAN",
      });
    expect(res.status).toBe(201);
    return { email, token: res.body.data.invitationToken as string };
  }

  function accept(invitation: { email: string; token: string }) {
    return request(app).post("/api/v1/auth/accept-invitation").send({
      token: invitation.token,
      email: invitation.email,
      password: "TestPassword123!",
    });
  }

  it("is refused with a plain error, changes nothing, and works again after reopening", async () => {
    const owner = await registerOwner("invite");
    const invitation = await invite(owner.token);
    expect((await cancel(owner.token)).status).toBe(200);

    const blocked = await accept(invitation);

    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe("INVITATION_COMPANY_CANCELLED");
    expect(blocked.body.error.message).toMatch(/cancelled/i);
    const member = await prisma.companyMember.findFirstOrThrow({
      where: { companyId: owner.companyId, role: "TECHNICIAN" },
      include: { user: { select: { passwordHash: true } } },
    });
    expect(member.status).toBe("INVITED");
    expect(member.invitationTokenHash).not.toBeNull();
    // No password was set for the invitee by the refused attempt.
    expect(member.user.passwordHash).toBeNull();

    expect((await reactivate(owner.token)).status).toBe(200);
    const ok = await accept(invitation);
    expect(ok.status).toBe(200);
    expect(ok.body.data.company.id).toBe(owner.companyId);
    expect(ok.body.data.company.cancelledAt).toBeNull();
  });

  it("does not tell anyone without the invited email that the company is cancelled", async () => {
    const owner = await registerOwner("invite-oracle");
    const invitation = await invite(owner.token);
    expect((await cancel(owner.token)).status).toBe(200);

    const res = await accept({
      token: invitation.token,
      email: "someone-else@example.com",
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVITATION_INVALID_OR_EXPIRED");
  });
});

describe("customer portal while the company is cancelled", () => {
  async function portalFixture(label: string) {
    const owner = await registerOwner(label);
    const customer = await createCustomer(owner.token);
    expect(customer.status).toBe(201);
    const customerId = customer.body.data.id as string;

    async function newGrant() {
      const linkToken = generateToken();
      const grant = await prisma.portalAccessGrant.create({
        data: {
          companyId: owner.companyId,
          customerId,
          scope: "WORKSPACE",
          issuedBy: owner.userId,
          linkTokenHash: hashToken(linkToken),
          linkExpiresAt: new Date(Date.now() + 7 * DAY_MS),
          status: "ACTIVE",
        },
      });
      return { grant, linkToken };
    }
    return { owner, customerId, newGrant };
  }

  function exchange(
    linkToken: string,
    deliver: "bearer" | "cookie" = "bearer",
  ) {
    return request(app)
      .post("/api/v1/portal/exchange")
      .set("X-Aera-Portal", "1")
      .send({ token: linkToken, deliver });
  }

  function probe(sessionToken: string) {
    return request(app).get("/api/v1/portal/session").set(bearer(sessionToken));
  }

  it("exchange shows the closed screen without burning the link; reopening restores it", async () => {
    const fx = await portalFixture("portal-exchange");
    const { grant, linkToken } = await fx.newGrant();
    expect((await cancel(fx.owner.token)).status).toBe(200);

    const closed = await exchange(linkToken);

    expect(closed.status).toBe(410);
    expect(closed.body.error.code).toBe("PORTAL_ACCESS_DEACTIVATED");
    expect(closed.body.data.state).toBe("DEACTIVATED");
    expect(closed.body.data.company.name).toEqual(expect.any(String));
    // Nothing was burned, revoked or created.
    const stored = await prisma.portalAccessGrant.findUniqueOrThrow({
      where: { id: grant.id },
    });
    expect(stored.status).toBe("ACTIVE");
    expect(stored.linkConsumedAt).toBeNull();
    expect(
      await prisma.portalSession.count({ where: { grantId: grant.id } }),
    ).toBe(0);

    expect((await reactivate(fx.owner.token)).status).toBe(200);
    const reopened = await exchange(linkToken);
    expect(reopened.status).toBe(200);
    expect(reopened.body.data.state).toBe("ACTIVE");
    expect((await probe(reopened.body.data.sessionToken)).status).toBe(200);
  });

  it("the web (cookie) exchange is closed the same way", async () => {
    const fx = await portalFixture("portal-cookie");
    const { linkToken } = await fx.newGrant();
    expect((await cancel(fx.owner.token)).status).toBe(200);

    const closed = await exchange(linkToken, "cookie");

    expect(closed.status).toBe(410);
    expect(closed.headers["set-cookie"]).toBeUndefined();
  });

  it("an open session shows the closed screen; the session survives and works again after reopening", async () => {
    const fx = await portalFixture("portal-session");
    const { grant, linkToken } = await fx.newGrant();
    const opened = await exchange(linkToken);
    expect(opened.status).toBe(200);
    const sessionToken = opened.body.data.sessionToken as string;
    expect((await probe(sessionToken)).status).toBe(200);

    expect((await cancel(fx.owner.token)).status).toBe(200);
    const closed = await probe(sessionToken);

    expect(closed.status).toBe(410);
    expect(closed.body.error.code).toBe("PORTAL_ACCESS_DEACTIVATED");
    expect(closed.body.data.state).toBe("DEACTIVATED");
    const session = await prisma.portalSession.findFirstOrThrow({
      where: { grantId: grant.id },
    });
    expect(session.revokedAt).toBeNull();
    expect(
      (
        await prisma.portalAccessGrant.findUniqueOrThrow({
          where: { id: grant.id },
        })
      ).status,
    ).toBe("ACTIVE");

    expect((await reactivate(fx.owner.token)).status).toBe(200);
    expect((await probe(sessionToken)).status).toBe(200);
  });

  it("does not close another company's portal", async () => {
    const cancelledFx = await portalFixture("portal-iso-a");
    const liveFx = await portalFixture("portal-iso-b");
    const live = await liveFx.newGrant();
    expect((await cancel(cancelledFx.owner.token)).status).toBe(200);

    const res = await exchange(live.linkToken);

    expect(res.status).toBe(200);
    expect((await probe(res.body.data.sessionToken)).status).toBe(200);
  });

  it("a link that was already deactivated stays closed after reopening", async () => {
    const fx = await portalFixture("portal-deactivated");
    const { grant, linkToken } = await fx.newGrant();
    await prisma.portalAccessGrant.update({
      where: { id: grant.id },
      data: {
        status: "DEACTIVATED",
        deactivatedAt: new Date(),
        deactivatedReason: "MANUAL",
      },
    });
    expect((await cancel(fx.owner.token)).status).toBe(200);
    expect((await reactivate(fx.owner.token)).status).toBe(200);

    const res = await exchange(linkToken);

    expect(res.status).toBe(410);
  });
});
