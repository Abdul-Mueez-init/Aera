/**
 * Phase 3.1, Batch B - AGENT_API_ENABLED=false contract.
 *
 * With the flag off (its default) the agent router is not mounted at all:
 * every /api/v1/agent path is the app's ordinary 404, with or without a valid
 * key, and nothing else is affected. The flag is deleted from the environment
 * below so this proves the DEFAULT, not just an explicit "false".
 */
import request from "supertest";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

delete process.env.AGENT_API_ENABLED;

type App = ReturnType<(typeof import("../src/app.js"))["buildApp"]>;
type Prisma = (typeof import("../src/db/prisma.js"))["prisma"];
type Issue =
  (typeof import("../src/modules/agent/agent.credentials.js"))["issueAgentCredential"];

let app: App;
let prisma: Prisma;
let issueAgentCredential: Issue;

beforeAll(async () => {
  app = (await import("../src/app.js")).buildApp();
  prisma = (await import("../src/db/prisma.js")).prisma;
  issueAgentCredential = (
    await import("../src/modules/agent/agent.credentials.js")
  ).issueAgentCredential;
}, 120_000);

describe("agent API disabled", () => {
  it("does not mount any agent route, even for a valid key", async () => {
    const id = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
    const company = await prisma.company.create({
      data: { name: `Disabled ${id}`, slug: `disabled-${id}` },
      select: { id: true },
    });
    const credential = await issueAgentCredential({
      companyId: company.id,
      label: "disabled-flag",
    });

    const paths = [
      "/api/v1/agent/company?dialledNumber=%2B15550001111",
      "/api/v1/agent/availability?dialledNumber=%2B15550001111",
      "/api/v1/agent/quote-follow-ups?dialledNumber=%2B15550001111",
      "/api/v1/agent/anything-else",
    ];
    for (const path of paths) {
      const anonymous = await request(app).get(path);
      expect(anonymous.status).toBe(404);
      expect(anonymous.body.error.code).toBe("NOT_FOUND");

      // A real key gets the same plain 404: no auth challenge, no route.
      const keyed = await request(app)
        .get(path)
        .set("Authorization", `Bearer ${credential.key}`);
      expect(keyed.status).toBe(404);
      expect(keyed.body).toEqual(anonymous.body);
    }

    // The write endpoint is just as absent.
    const anonymousPost = await request(app)
      .post("/api/v1/agent/requests")
      .send({});
    expect(anonymousPost.status).toBe(404);
    expect(anonymousPost.body.error.code).toBe("NOT_FOUND");
    const keyedPost = await request(app)
      .post("/api/v1/agent/requests")
      .set("Authorization", `Bearer ${credential.key}`)
      .send({});
    expect(keyedPost.status).toBe(404);
    expect(keyedPost.body).toEqual(anonymousPost.body);

    // And the follow-up outcome write (Phase 3.5).
    const followUpPost = await request(app)
      .post("/api/v1/agent/quote-follow-ups/outcomes")
      .set("Authorization", `Bearer ${credential.key}`)
      .send({});
    expect(followUpPost.status).toBe(404);
    expect(followUpPost.body.error.code).toBe("NOT_FOUND");

    // So is the Retell adapter.
    const anonymousRetell = await request(app)
      .post("/api/v1/agent/retell/requests")
      .send({});
    expect(anonymousRetell.status).toBe(404);
    expect(anonymousRetell.body.error.code).toBe("NOT_FOUND");
    const keyedRetell = await request(app)
      .post("/api/v1/agent/retell/requests")
      .set("Authorization", `Bearer ${credential.key}`)
      .send({});
    expect(keyedRetell.status).toBe(404);
    expect(keyedRetell.body).toEqual(anonymousRetell.body);

    const health = await request(app).get("/api/v1/health");
    expect(health.status).toBe(200);
  });
});
