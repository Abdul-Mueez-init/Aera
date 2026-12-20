/**
 * Phase 3.1, Batch A - authentication for the AI voice agent's API.
 *
 * Proves: every way of presenting a bad key (none, malformed, unknown,
 * revoked, a staff JWT) gets one identical 401; a good key identifies exactly
 * one company and sets request.agent but never request.auth; a staff JWT
 * cannot use agent routes and an agent key cannot use staff routes; revoking
 * a key stops it at once while a second key keeps working (rotation by
 * overlap); a cancelled company is read-only for the agent exactly as it is
 * for staff; and no key ever reaches a log line.
 *
 * The routes under test are a test-only probe, not the real /api/v1/agent
 * router (that arrives in a later batch).
 */
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { errorHandler } from "../src/common/errors.js";
import { logger } from "../src/common/logger.js";
import { prisma } from "../src/db/prisma.js";
import { requireAgent } from "../src/modules/agent/agent.auth.js";
import {
  AGENT_KEY_PREFIX,
  generateAgentKey,
  issueAgentCredential,
  revokeAgentCredential,
} from "../src/modules/agent/agent.credentials.js";

const PASSWORD = "correct-horse-battery-staple";
const FIXED_REQUEST_ID = "agent-auth-test-request";

const staffApp = buildApp();

const probeApp = express();
probeApp.use(express.json());
function probe(request: express.Request, response: express.Response) {
  response.status(200).json({
    data: {
      agent: request.agent,
      authIsSet: request.auth !== undefined,
    },
  });
}
probeApp.get("/probe", requireAgent, probe);
probeApp.post("/probe", requireAgent, probe);
probeApp.use(errorHandler);

function suffix(label: string) {
  return `${label}-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
}

async function createCompany(label: string) {
  const id = suffix(label);
  return prisma.company.create({
    data: { name: `Company ${id}`, slug: `company-${id}`, timezone: "UTC" },
    select: { id: true },
  });
}

async function registerOwner(label: string) {
  const id = suffix(label);
  const response = await request(staffApp)
    .post("/api/v1/auth/register")
    .send({
      email: `owner-${id}@example.com`,
      password: PASSWORD,
      firstName: "Owner",
      lastName: label,
      companyName: `Company ${id}`,
    });
  expect(response.status).toBe(201);
  return {
    token: response.body.data.accessToken as string,
    companyId: response.body.data.company.id as string,
  };
}

function agentGet(key: string | undefined, path = "/probe") {
  const call = request(probeApp)
    .get(path)
    .set("x-request-id", FIXED_REQUEST_ID);
  return key === undefined ? call : call.set("Authorization", `Bearer ${key}`);
}

function agentPost(key: string) {
  return request(probeApp)
    .post("/probe")
    .set("x-request-id", FIXED_REQUEST_ID)
    .set("Authorization", `Bearer ${key}`)
    .send({});
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("agent authentication denies uniformly", () => {
  it("gives one identical 401 for every kind of bad credential", async () => {
    const company = await createCompany("uniform");
    const revoked = await issueAgentCredential({
      companyId: company.id,
      label: "soon revoked",
    });
    await revokeAgentCredential(company.id, revoked.id);
    const owner = await registerOwner("uniform-jwt");
    const randomPart = generateAgentKey().slice(AGENT_KEY_PREFIX.length);

    const attempts: Array<{ name: string; header: string | undefined }> = [
      { name: "no header", header: undefined },
      { name: "Basic scheme", header: "Basic dXNlcjpwYXNz" },
      { name: "Bearer with nothing", header: "Bearer " },
      { name: "garbage", header: "Bearer not-a-key" },
      { name: "wrong prefix", header: `Bearer aera_user_${randomPart}` },
      { name: "too short", header: `Bearer ${AGENT_KEY_PREFIX}abc` },
      { name: "too long", header: `Bearer ${AGENT_KEY_PREFIX}${randomPart}x` },
      {
        name: "well-formed but unknown",
        header: `Bearer ${generateAgentKey()}`,
      },
      { name: "revoked", header: `Bearer ${revoked.key}` },
      { name: "a staff access token", header: `Bearer ${owner.token}` },
    ];

    const outcomes: Array<{ name: string; status: number; body: unknown }> = [];
    for (const attempt of attempts) {
      const call = request(probeApp)
        .get("/probe")
        .set("x-request-id", FIXED_REQUEST_ID);
      const response = await (attempt.header === undefined
        ? call
        : call.set("Authorization", attempt.header));
      outcomes.push({
        name: attempt.name,
        status: response.status,
        body: response.body,
      });
    }

    for (const outcome of outcomes) {
      expect(outcome.status, outcome.name).toBe(401);
      expect(outcome.body, outcome.name).toEqual(outcomes[0].body);
    }
    expect(outcomes[0].body).toMatchObject({
      error: { code: "AGENT_AUTH_INVALID" },
    });
    // The same holds for writes: a bad key never reaches the cancelled gate.
    const write = await agentPost(revoked.key);
    expect(write.status).toBe(401);
    expect(write.body).toEqual(outcomes[0].body);
  });
});

describe("a good agent key", () => {
  it("identifies exactly its own company and sets request.agent, never request.auth", async () => {
    const first = await createCompany("identify-a");
    const second = await createCompany("identify-b");
    const firstKey = await issueAgentCredential({
      companyId: first.id,
      label: "first",
    });
    const secondKey = await issueAgentCredential({
      companyId: second.id,
      label: "second",
    });

    const asFirst = await agentGet(firstKey.key);
    expect(asFirst.status).toBe(200);
    expect(asFirst.body.data.authIsSet).toBe(false);
    expect(asFirst.body.data.agent).toMatchObject({
      credentialId: firstKey.id,
      companyId: first.id,
      label: "first",
      agentPhoneE164: null,
    });

    const asSecond = await agentGet(secondKey.key);
    expect(asSecond.body.data.agent.companyId).toBe(second.id);
    expect(asSecond.body.data.agent.credentialId).toBe(secondKey.id);
    expect(JSON.stringify(asFirst.body)).not.toContain(second.id);
  });
});

describe("agent keys and staff tokens stay in separate worlds", () => {
  it("rejects an agent key on a staff route, for reads and writes", async () => {
    const company = await createCompany("separation");
    const issued = await issueAgentCredential({
      companyId: company.id,
      label: "separation",
    });

    const read = await request(staffApp)
      .get("/api/v1/customers")
      .set("Authorization", `Bearer ${issued.key}`);
    expect(read.status).toBe(401);
    expect(read.body.error.code).toBe("AUTH_SESSION_EXPIRED");

    const write = await request(staffApp)
      .post("/api/v1/customers")
      .set("Authorization", `Bearer ${issued.key}`)
      .send({ firstName: "Sneaky", lastName: "Agent" });
    expect(write.status).toBe(401);
    expect(write.body.error.code).toBe("AUTH_SESSION_EXPIRED");
    expect(
      await prisma.customer.count({ where: { companyId: company.id } }),
    ).toBe(0);
  });

  it("rejects a staff access token on an agent route", async () => {
    const owner = await registerOwner("separation-jwt");
    const response = await agentGet(owner.token);
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe("AGENT_AUTH_INVALID");
  });
});

describe("revoking and rotating keys", () => {
  it("stops a revoked key immediately while a second key keeps working", async () => {
    const company = await createCompany("rotation");
    const oldKey = await issueAgentCredential({
      companyId: company.id,
      label: "old",
    });
    const newKey = await issueAgentCredential({
      companyId: company.id,
      label: "new",
    });

    expect((await agentGet(oldKey.key)).status).toBe(200);
    expect((await agentGet(newKey.key)).status).toBe(200);

    await revokeAgentCredential(company.id, oldKey.id);

    const afterOld = await agentGet(oldKey.key);
    expect(afterOld.status).toBe(401);
    expect(afterOld.body.error.code).toBe("AGENT_AUTH_INVALID");
    expect((await agentGet(newKey.key)).status).toBe(200);
  });
});

describe("a cancelled company is read-only for the agent", () => {
  it("answers exactly as the staff gate does, and recovers on reopen", async () => {
    const owner = await registerOwner("cancelled");
    const issued = await issueAgentCredential({
      companyId: owner.companyId,
      label: "cancelled",
    });

    const cancel = await request(staffApp)
      .post("/api/v1/companies/current/cancel")
      .set("Authorization", `Bearer ${owner.token}`)
      .send({ password: PASSWORD });
    expect(cancel.status).toBe(200);

    // Reads still work, and say so.
    const read = await agentGet(issued.key);
    expect(read.status).toBe(200);
    expect(read.body.data.agent.companyCancelledAt).not.toBeNull();
    const staffRead = await request(staffApp)
      .get("/api/v1/customers")
      .set("Authorization", `Bearer ${owner.token}`);
    expect(staffRead.status).toBe(200);

    // Writes are refused with the very same answer on both doors.
    const agentWrite = await agentPost(issued.key);
    const staffWrite = await request(staffApp)
      .post("/api/v1/customers")
      .set("Authorization", `Bearer ${owner.token}`)
      .send({ firstName: "Blocked", lastName: "Write" });
    expect(staffWrite.status).toBe(403);
    expect(agentWrite.status).toBe(staffWrite.status);
    expect(agentWrite.body.error).toEqual(staffWrite.body.error);
    expect(agentWrite.body.error.code).toBe("COMPANY_CANCELLED");
    expect(agentWrite.body.data).toEqual(staffWrite.body.data);
    expect(agentWrite.body.data.state).toBe("CANCELLED");

    // A bad key learns nothing about the company's state.
    const badWrite = await agentPost(generateAgentKey());
    expect(badWrite.status).toBe(401);
    expect(badWrite.body.error.code).toBe("AGENT_AUTH_INVALID");

    // Reopening restores writes at once, with no new key needed.
    const reactivate = await request(staffApp)
      .post("/api/v1/companies/current/reactivate")
      .set("Authorization", `Bearer ${owner.token}`)
      .send({});
    expect(reactivate.status).toBe(200);
    expect((await agentPost(issued.key)).status).toBe(200);
  });
});

describe("secrets and logging", () => {
  it("never lets an agent key reach a log line", async () => {
    const levels = [
      "trace",
      "debug",
      "info",
      "warn",
      "error",
      "fatal",
    ] as const;
    const spies = levels.map((level) => vi.spyOn(logger, level));

    const company = await createCompany("logging");
    const issued = await issueAgentCredential({
      companyId: company.id,
      label: "logging",
    });
    const revoked = await issueAgentCredential({
      companyId: company.id,
      label: "logging revoked",
    });
    await revokeAgentCredential(company.id, revoked.id);
    const unknown = generateAgentKey();

    await agentGet(issued.key);
    await agentGet(revoked.key);
    await agentGet(unknown);
    // The full app also logs every request; the key must not show up there.
    await request(staffApp)
      .get("/api/v1/customers")
      .set("Authorization", `Bearer ${issued.key}`);

    const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
    expect(logged).toContain("Agent credential issued");
    expect(logged).toContain("Request completed");
    for (const key of [issued.key, revoked.key, unknown]) {
      expect(logged).not.toContain(key);
      expect(logged).not.toContain(key.slice(AGENT_KEY_PREFIX.length));
    }
  });
});
