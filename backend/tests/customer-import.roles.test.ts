import request from "supertest";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { prisma } from "../src/db/prisma.js";

const app = buildApp();
const PREVIEW = "/api/v1/customers/import/preview";
const COMMIT = "/api/v1/customers/import/commit";
const BODY = { csv: "Name,Email\nRole Check,role-check@example.com" };

function uniqueSuffix(label: string) {
  return `${label}-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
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
    .set("Authorization", `Bearer ${ownerAccessToken}`)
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
  return { accessToken: accept.body.data.accessToken as string };
}

describe("customer import: role access", () => {
  it("returns 401 for anonymous callers on both endpoints", async () => {
    for (const path of [PREVIEW, COMMIT]) {
      const response = await request(app).post(path).send(BODY);
      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe("AUTH_SESSION_EXPIRED");
    }
  });

  it("returns 403 for a technician on preview and commit and writes nothing", async () => {
    const owner = await registerOwner("roles-tech");
    const tech = await inviteAndAccept(owner.accessToken, "TECHNICIAN", "Tina");
    const auth = { Authorization: `Bearer ${tech.accessToken}` };

    for (const path of [PREVIEW, COMMIT]) {
      const response = await request(app).post(path).set(auth).send(BODY);
      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe("AUTH_FORBIDDEN");
    }
    // Denied before the body is even looked at.
    const empty = await request(app).post(COMMIT).set(auth).send({});
    expect(empty.status).toBe(403);

    expect(
      await prisma.customer.count({ where: { companyId: owner.companyId } }),
    ).toBe(0);
  });

  it("lets a dispatcher preview and commit into their own company", async () => {
    const owner = await registerOwner("roles-dispatch");
    const dispatcher = await inviteAndAccept(
      owner.accessToken,
      "DISPATCHER",
      "Dana",
    );
    const auth = { Authorization: `Bearer ${dispatcher.accessToken}` };

    const preview = await request(app).post(PREVIEW).set(auth).send(BODY);
    expect(preview.status).toBe(200);
    expect(preview.body.data.summary.ok).toBe(1);
    expect(
      await prisma.customer.count({ where: { companyId: owner.companyId } }),
    ).toBe(0);

    const commit = await request(app).post(COMMIT).set(auth).send(BODY);
    expect(commit.status).toBe(200);
    expect(commit.body.data.summary.created).toBe(1);
    expect(
      await prisma.customer.count({ where: { companyId: owner.companyId } }),
    ).toBe(1);
  });
});
