/**
 * Task 1.10a2 — QuickBooks Online OAuth connection backend.
 *
 * Intuit is never contacted: global `fetch` is replaced by a mock in every
 * test. Covers the connect URL and signed state, the callback (state, owner
 * re-check, encrypted storage with AAD, realm change, static HTML), disconnect,
 * the owner-only gates, the safe list, and getValidQboAccessToken (rotation,
 * definitive vs transient failure, single-flight, compare-and-swap).
 */
import request from "supertest";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { prisma } from "../src/db/prisma.js";
import {
  decryptToken,
  encryptToken,
} from "../src/common/crypto/token-cipher.js";
import {
  AccountingReconnectRequiredError,
  getValidQboAccessToken,
  qboTokenContext,
} from "../src/modules/accounting/qbo.service.js";
import { AccountingConnectionNotConnectedError } from "../src/modules/accounting/accounting-sync.errors.js";
import { QboTransientError } from "../src/modules/accounting/qbo.oauth.js";
import { signQboState } from "../src/modules/accounting/qbo.state.js";

const app = buildApp();
const createdCompanyIds: string[] = [];

const ENV_KEYS = [
  "QBO_CLIENT_ID",
  "QBO_CLIENT_SECRET",
  "QBO_REDIRECT_URI",
  "QBO_ENVIRONMENT",
  "ACCOUNTING_TOKEN_ENCRYPTION_KEY",
] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> =
  {};
const TEST_ENV: Record<(typeof ENV_KEYS)[number], string> = {
  QBO_CLIENT_ID: "test-client-id",
  QBO_CLIENT_SECRET: "test-client-secret",
  QBO_REDIRECT_URI: "https://api.example.test/api/v1/accounting/quickbooks/callback",
  QBO_ENVIRONMENT: "sandbox",
  ACCOUNTING_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
};

const TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
const REVOKE_URL = "https://developer.api.intuit.com/v2/oauth2/tokens/revoke";
const CALLBACK = "/api/v1/accounting/quickbooks/callback";
const PROVIDER = "QUICKBOOKS_ONLINE" as const;

const fetchMock = vi.fn();

beforeAll(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    process.env[key] = TEST_ENV[key];
  }
});

afterAll(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  const where = { companyId: { in: createdCompanyIds } };
  await prisma.accountingExternalMapping.deleteMany({ where });
  await prisma.accountingConnection.deleteMany({ where });
});

beforeEach(() => {
  fetchMock.mockReset();
  // Any call a test did not expect fails loudly instead of hitting Intuit.
  fetchMock.mockRejectedValue(new Error("unexpected network call"));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of ENV_KEYS) process.env[key] = TEST_ENV[key];
});

// ---- helpers ---------------------------------------------------------------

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
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  return {
    accessToken: res.body.data.accessToken as string,
    companyId,
    userId: user.id,
  };
}

async function acceptedDispatcherToken(ownerAccessToken: string) {
  const email = `dispatcher-${uniqueSuffix("qbo")}@example.com`;
  const invite = await request(app)
    .post("/api/v1/companies/current/invitations")
    .set(bearer(ownerAccessToken))
    .send({ email, firstName: "Team", lastName: "User", role: "DISPATCHER" });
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

type Owner = Awaited<ReturnType<typeof registerOwner>>;

async function startFlow(owner: Owner) {
  const res = await request(app)
    .post("/api/v1/accounting/quickbooks/connect")
    .set(bearer(owner.accessToken));
  expect(res.status).toBe(200);
  const url = new URL(res.body.data.authorizeUrl as string);
  return { url, state: url.searchParams.get("state") as string };
}

function tokenResponse(opts: {
  access: string;
  refresh: string;
  expiresIn?: number;
  refreshIn?: number;
}) {
  return new Response(
    JSON.stringify({
      access_token: opts.access,
      refresh_token: opts.refresh,
      expires_in: opts.expiresIn ?? 3600,
      x_refresh_token_expires_in: opts.refreshIn ?? 8726400,
      token_type: "bearer",
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function callback(state: string, extra: Record<string, string> = {}) {
  return request(app)
    .get(CALLBACK)
    .query({ code: "auth-code-1", realmId: "9130000001", state, ...extra });
}

async function connectViaFlow(
  owner: Owner,
  opts: { realmId?: string; access?: string; refresh?: string } = {},
) {
  const { state } = await startFlow(owner);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () =>
    tokenResponse({
      access: opts.access ?? "access-1",
      refresh: opts.refresh ?? "refresh-1",
    }),
  );
  const res = await callback(state, { realmId: opts.realmId ?? "9130000001" });
  expect(res.status).toBe(200);
  fetchMock.mockReset();
  fetchMock.mockRejectedValue(new Error("unexpected network call"));
}

const connectionOf = (companyId: string) =>
  prisma.accountingConnection.findUnique({
    where: { companyId_provider: { companyId, provider: PROVIDER } },
  });

// ---- connect ---------------------------------------------------------------

describe("POST /accounting/quickbooks/connect", () => {
  it("returns an Intuit authorize URL with scope, redirect and a signed state", async () => {
    const owner = await registerOwner("connect");
    const { url, state } = await startFlow(owner);

    expect(url.origin + url.pathname).toBe(
      "https://appcenter.intuit.com/connect/oauth2",
    );
    expect(url.searchParams.get("client_id")).toBe("test-client-id");
    expect(url.searchParams.get("scope")).toBe(
      "com.intuit.quickbooks.accounting",
    );
    expect(url.searchParams.get("redirect_uri")).toBe(
      TEST_ENV.QBO_REDIRECT_URI,
    );
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(state.length).toBeGreaterThan(20);
    // The client secret never appears in the URL.
    expect(url.toString()).not.toContain("test-client-secret");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers 503 when configuration is missing, and the rest of the API still works", async () => {
    const owner = await registerOwner("noconfig");
    delete process.env.QBO_CLIENT_SECRET;

    const res = await request(app)
      .post("/api/v1/accounting/quickbooks/connect")
      .set(bearer(owner.accessToken));
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("ACCOUNTING_NOT_CONFIGURED");
    expect(JSON.stringify(res.body)).not.toContain("QBO_");

    const list = await request(app)
      .get("/api/v1/accounting/connections")
      .set(bearer(owner.accessToken));
    expect(list.status).toBe(200);
  });

  it("answers 503 for an invalid QBO_ENVIRONMENT or a non-https production redirect", async () => {
    const owner = await registerOwner("badenv");
    process.env.QBO_ENVIRONMENT = "staging";
    const a = await request(app)
      .post("/api/v1/accounting/quickbooks/connect")
      .set(bearer(owner.accessToken));
    expect(a.status).toBe(503);

    process.env.QBO_ENVIRONMENT = "production";
    process.env.QBO_REDIRECT_URI = "http://api.example.test/cb";
    const b = await request(app)
      .post("/api/v1/accounting/quickbooks/connect")
      .set(bearer(owner.accessToken));
    expect(b.status).toBe(503);
  });
});

// ---- access gates ------------------------------------------------------------

describe("owner-only gates", () => {
  it("rejects unauthenticated callers with 401", async () => {
    for (const [method, path] of [
      ["get", "/api/v1/accounting/connections"],
      ["post", "/api/v1/accounting/quickbooks/connect"],
      ["post", "/api/v1/accounting/quickbooks/disconnect"],
    ] as const) {
      const res = await request(app)[method](path);
      expect(res.status).toBe(401);
    }
  });

  it("rejects a dispatcher with 403 on every owner route", async () => {
    const owner = await registerOwner("gates");
    const dispatcher = await acceptedDispatcherToken(owner.accessToken);
    await connectViaFlow(owner);

    for (const [method, path] of [
      ["get", "/api/v1/accounting/connections"],
      ["post", "/api/v1/accounting/quickbooks/connect"],
      ["post", "/api/v1/accounting/quickbooks/disconnect"],
    ] as const) {
      const res = await request(app)[method](path).set(bearer(dispatcher));
      expect(res.status).toBe(403);
    }
    // The dispatcher's disconnect attempt changed nothing.
    expect((await connectionOf(owner.companyId))?.status).toBe("CONNECTED");
  });
});

// ---- callback ----------------------------------------------------------------

describe("GET /accounting/quickbooks/callback", () => {
  it("stores tokens ENCRYPTED with AAD, marks CONNECTED, and returns static HTML", async () => {
    const owner = await registerOwner("cb-ok");
    const { state } = await startFlow(owner);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () =>
      tokenResponse({ access: "access-1", refresh: "refresh-1" }),
    );

    const res = await callback(state);

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    // Nothing from the request is reflected into the page.
    expect(res.text).not.toContain("auth-code-1");
    expect(res.text).not.toContain("9130000001");
    expect(res.text).not.toContain(state);

    // Exactly one call: the code exchange, with Basic auth and the right form.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(TOKEN_URL);
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(
      `Basic ${Buffer.from("test-client-id:test-client-secret").toString("base64")}`,
    );
    const form = new URLSearchParams(init.body as string);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe("auth-code-1");
    expect(form.get("redirect_uri")).toBe(TEST_ENV.QBO_REDIRECT_URI);

    const row = await connectionOf(owner.companyId);
    expect(row).not.toBeNull();
    expect(row!.status).toBe("CONNECTED");
    expect(row!.externalCompanyId).toBe("9130000001");
    expect(row!.connectedById).toBe(owner.userId);
    expect(row!.scopes).toBe("com.intuit.quickbooks.accounting");
    expect(row!.lastError).toBeNull();
    expect(row!.accessTokenExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    expect(row!.refreshTokenExpiresAt!.getTime()).toBeGreaterThan(Date.now());

    // Ciphertext, not plaintext.
    expect(row!.accessTokenEncrypted).not.toBe("access-1");
    expect(row!.refreshTokenEncrypted).not.toBe("refresh-1");
    expect(row!.accessTokenEncrypted).toMatch(/^v1:/);
    expect(row!.accessTokenEncrypted).not.toContain("access-1");

    // Right AAD decrypts; wrong AAD (other company / other provider) fails.
    const context = `${owner.companyId}:QUICKBOOKS_ONLINE`;
    expect(context).toBe(qboTokenContext(owner.companyId));
    expect(decryptToken(row!.accessTokenEncrypted!, context)).toBe("access-1");
    expect(decryptToken(row!.refreshTokenEncrypted!, context)).toBe(
      "refresh-1",
    );
    expect(() =>
      decryptToken(row!.accessTokenEncrypted!, `${randomUUID()}:QUICKBOOKS_ONLINE`),
    ).toThrow();
    expect(() =>
      decryptToken(row!.accessTokenEncrypted!, `${owner.companyId}:XERO`),
    ).toThrow();
  });

  it("rejects a tampered state with 400 and does not spend the code", async () => {
    const owner = await registerOwner("cb-tamper");
    const { state } = await startFlow(owner);
    const [payload, signature] = state.split(".");
    const forgedPayload = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(payload, "base64url").toString()),
        cid: randomUUID(),
      }),
    ).toString("base64url");

    for (const bad of [`${forgedPayload}.${signature}`, `${payload}.AAAA`, "junk"]) {
      const res = await callback(bad);
      expect(res.status).toBe(400);
      expect(res.headers["content-type"]).toContain("text/html");
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await connectionOf(owner.companyId)).toBeNull();
  });

  it("rejects an expired state with 400", async () => {
    const owner = await registerOwner("cb-expired");
    const old = signQboState(
      { companyId: owner.companyId, userId: owner.userId },
      new Date(Date.now() - 11 * 60 * 1000),
    );
    const res = await callback(old);
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await connectionOf(owner.companyId)).toBeNull();
  });

  it("rejects a missing code or an invalid realmId with 400", async () => {
    const owner = await registerOwner("cb-shape");
    const { state } = await startFlow(owner);
    const noCode = await request(app).get(CALLBACK).query({ realmId: "1", state });
    expect(noCode.status).toBe(400);
    const badRealm = await callback(state, { realmId: "<script>" });
    expect(badRealm.status).toBe(400);
    expect(badRealm.text).not.toContain("<script>");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a state whose user was demoted, suspended or deactivated since (403)", async () => {
    const demoted = await registerOwner("cb-demoted");
    const demotedState = (await startFlow(demoted)).state;
    await prisma.companyMember.update({
      where: {
        companyId_userId: { companyId: demoted.companyId, userId: demoted.userId },
      },
      data: { role: "DISPATCHER" },
    });
    expect((await callback(demotedState)).status).toBe(403);
    expect(await connectionOf(demoted.companyId)).toBeNull();

    const suspended = await registerOwner("cb-suspended");
    const suspendedState = (await startFlow(suspended)).state;
    await prisma.companyMember.update({
      where: {
        companyId_userId: {
          companyId: suspended.companyId,
          userId: suspended.userId,
        },
      },
      data: { status: "SUSPENDED" },
    });
    expect((await callback(suspendedState)).status).toBe(403);

    const inactive = await registerOwner("cb-inactive");
    const inactiveState = (await startFlow(inactive)).state;
    await prisma.user.update({
      where: { id: inactive.userId },
      data: { isActive: false },
    });
    expect((await callback(inactiveState)).status).toBe(403);

    // The one-time code was never spent for any of them.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps Intuit rejection to 400 and an Intuit outage to 502, storing nothing", async () => {
    const owner = await registerOwner("cb-intuit-fail");
    const { state } = await startFlow(owner);

    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response("{}", { status: 400 }));
    expect((await callback(state)).status).toBe(400);

    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response("", { status: 503 }));
    expect((await callback(state)).status).toBe(502);

    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new Error("socket hang up"));
    expect((await callback(state)).status).toBe(502);

    expect(await connectionOf(owner.companyId)).toBeNull();
  });

  it("answers 503 without spending the code when config or the encryption key is missing", async () => {
    const owner = await registerOwner("cb-noconfig");
    const { state } = await startFlow(owner);

    delete process.env.QBO_CLIENT_ID;
    expect((await callback(state)).status).toBe(503);
    process.env.QBO_CLIENT_ID = TEST_ENV.QBO_CLIENT_ID;

    delete process.env.ACCOUNTING_TOKEN_ENCRYPTION_KEY;
    expect((await callback(state)).status).toBe(503);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(await connectionOf(owner.companyId)).toBeNull();
  });

  it("purges mappings when the QuickBooks realm changes, keeps them for the same realm", async () => {
    const owner = await registerOwner("cb-realm");
    await connectViaFlow(owner, { realmId: "1111" });
    const connection = (await connectionOf(owner.companyId))!;
    await prisma.accountingExternalMapping.create({
      data: {
        companyId: owner.companyId,
        connectionId: connection.id,
        entityType: "CUSTOMER",
        localId: randomUUID(),
        externalId: "QB-1",
      },
    });
    await prisma.accountingConnection.update({
      where: { id: connection.id },
      data: { lastSyncAt: new Date() },
    });

    // Same realm: mapping and sync history survive.
    await connectViaFlow(owner, { realmId: "1111", access: "a2", refresh: "r2" });
    expect(
      await prisma.accountingExternalMapping.count({
        where: { companyId: owner.companyId },
      }),
    ).toBe(1);
    const same = (await connectionOf(owner.companyId))!;
    expect(same.id).toBe(connection.id);
    expect(same.lastSyncAt).not.toBeNull();
    expect(decryptToken(same.accessTokenEncrypted!, qboTokenContext(owner.companyId))).toBe("a2");

    // Different realm: all mappings go, sync history resets.
    await connectViaFlow(owner, { realmId: "2222", access: "a3", refresh: "r3" });
    expect(
      await prisma.accountingExternalMapping.count({
        where: { companyId: owner.companyId },
      }),
    ).toBe(0);
    const changed = (await connectionOf(owner.companyId))!;
    expect(changed.externalCompanyId).toBe("2222");
    expect(changed.lastSyncAt).toBeNull();
    expect(changed.status).toBe("CONNECTED");
  });
});

// ---- list --------------------------------------------------------------------

describe("GET /accounting/connections", () => {
  it("returns safe fields only and never any token material", async () => {
    const owner = await registerOwner("list");
    await connectViaFlow(owner, { access: "secret-access-xyz", refresh: "secret-refresh-xyz" });

    const res = await request(app)
      .get("/api/v1/accounting/connections")
      .set(bearer(owner.accessToken));
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(Object.keys(res.body.data[0]).sort()).toEqual(
      [
        "connectedById",
        "createdAt",
        "externalCompanyId",
        "id",
        "lastError",
        "lastSyncAt",
        "provider",
        "refreshTokenExpiresAt",
        "scopes",
        "status",
        "updatedAt",
      ].sort(),
    );
    const text = JSON.stringify(res.body);
    expect(text).not.toContain("secret-access-xyz");
    expect(text).not.toContain("secret-refresh-xyz");
    expect(text).not.toMatch(/Encrypted/);
    expect(text).not.toContain("v1:");
  });

  it("never lists another company's connection", async () => {
    const a = await registerOwner("list-a");
    const b = await registerOwner("list-b");
    await connectViaFlow(a);
    const res = await request(app)
      .get("/api/v1/accounting/connections")
      .set(bearer(b.accessToken));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });
});

// ---- disconnect ----------------------------------------------------------------

describe("POST /accounting/quickbooks/disconnect", () => {
  it("revokes best-effort, wipes tokens, keeps realm and mappings", async () => {
    const owner = await registerOwner("disc");
    await connectViaFlow(owner, { realmId: "5555", refresh: "refresh-to-revoke" });
    const connection = (await connectionOf(owner.companyId))!;
    await prisma.accountingExternalMapping.create({
      data: {
        companyId: owner.companyId,
        connectionId: connection.id,
        entityType: "INVOICE",
        localId: randomUUID(),
        externalId: "QB-9",
      },
    });
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response("", { status: 200 }));

    const res = await request(app)
      .post("/api/v1/accounting/quickbooks/disconnect")
      .set(bearer(owner.accessToken));

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("DISCONNECTED");
    expect(JSON.stringify(res.body)).not.toMatch(/Encrypted|refresh-to-revoke/);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(REVOKE_URL);
    expect(JSON.parse(init.body as string)).toEqual({ token: "refresh-to-revoke" });

    const row = (await connectionOf(owner.companyId))!;
    expect(row.status).toBe("DISCONNECTED");
    expect(row.accessTokenEncrypted).toBeNull();
    expect(row.refreshTokenEncrypted).toBeNull();
    expect(row.accessTokenExpiresAt).toBeNull();
    expect(row.refreshTokenExpiresAt).toBeNull();
    expect(row.externalCompanyId).toBe("5555");
    expect(
      await prisma.accountingExternalMapping.count({
        where: { companyId: owner.companyId },
      }),
    ).toBe(1);
  });

  it("still wipes when Intuit is unreachable, and is idempotent", async () => {
    const owner = await registerOwner("disc-offline");
    await connectViaFlow(owner);
    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new Error("offline"));

    const first = await request(app)
      .post("/api/v1/accounting/quickbooks/disconnect")
      .set(bearer(owner.accessToken));
    expect(first.status).toBe(200);
    expect((await connectionOf(owner.companyId))!.refreshTokenEncrypted).toBeNull();

    fetchMock.mockClear();
    const second = await request(app)
      .post("/api/v1/accounting/quickbooks/disconnect")
      .set(bearer(owner.accessToken));
    expect(second.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled(); // nothing left to revoke
  });

  it("works even when QBO_* is not configured, and 404s when never connected", async () => {
    const owner = await registerOwner("disc-noconfig");
    const never = await request(app)
      .post("/api/v1/accounting/quickbooks/disconnect")
      .set(bearer(owner.accessToken));
    expect(never.status).toBe(404);

    await connectViaFlow(owner);
    delete process.env.QBO_CLIENT_ID;
    const res = await request(app)
      .post("/api/v1/accounting/quickbooks/disconnect")
      .set(bearer(owner.accessToken));
    expect(res.status).toBe(200);
    expect((await connectionOf(owner.companyId))!.status).toBe("DISCONNECTED");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ---- getValidQboAccessToken ------------------------------------------------------

describe("getValidQboAccessToken", () => {
  let owner: Owner;
  let context: string;

  beforeAll(async () => {
    owner = await registerOwner("token");
    context = qboTokenContext(owner.companyId);
  });

  async function seed(opts: {
    access?: string;
    refresh?: string;
    expiresInMs?: number;
    rawAccess?: string;
    rawRefresh?: string;
  } = {}) {
    await prisma.accountingExternalMapping.deleteMany({
      where: { companyId: owner.companyId },
    });
    await prisma.accountingConnection.deleteMany({
      where: { companyId: owner.companyId },
    });
    return prisma.accountingConnection.create({
      data: {
        companyId: owner.companyId,
        provider: PROVIDER,
        status: "CONNECTED",
        externalCompanyId: "7777",
        accessTokenEncrypted:
          opts.rawAccess ?? encryptToken(opts.access ?? "old-access", context),
        refreshTokenEncrypted:
          opts.rawRefresh ?? encryptToken(opts.refresh ?? "old-refresh", context),
        accessTokenExpiresAt: new Date(Date.now() + (opts.expiresInMs ?? -60_000)),
        refreshTokenExpiresAt: new Date(Date.now() + 86_400_000),
        scopes: "com.intuit.quickbooks.accounting",
        connectedById: owner.userId,
      },
    });
  }

  const reread = () => connectionOf(owner.companyId).then((r) => r!);

  it("returns the stored token without any network call while it is fresh", async () => {
    const row = await seed({ expiresInMs: 60 * 60 * 1000 });
    await expect(getValidQboAccessToken(row)).resolves.toBe("old-access");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refreshes an expired token, rotates both tokens and persists them", async () => {
    const row = await seed({});
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () =>
      tokenResponse({ access: "new-access", refresh: "new-refresh" }),
    );

    await expect(getValidQboAccessToken(row)).resolves.toBe("new-access");

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(TOKEN_URL);
    const form = new URLSearchParams(init.body as string);
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("refresh_token")).toBe("old-refresh");

    const stored = await reread();
    expect(stored.status).toBe("CONNECTED");
    expect(decryptToken(stored.accessTokenEncrypted!, context)).toBe("new-access");
    expect(decryptToken(stored.refreshTokenEncrypted!, context)).toBe("new-refresh");
    expect(stored.accessTokenExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 50 * 60_000);
    expect(stored.lastError).toBeNull();
  });

  it("refreshes when less than the safety margin remains", async () => {
    const row = await seed({ expiresInMs: 2 * 60_000 });
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () =>
      tokenResponse({ access: "margin-access", refresh: "margin-refresh" }),
    );
    await expect(getValidQboAccessToken(row)).resolves.toBe("margin-access");
  });

  it.each([400, 401])(
    "marks the connection ERROR on a definitive %i rejection",
    async (status) => {
      const row = await seed({});
      fetchMock.mockReset();
      fetchMock.mockImplementation(
        async () => new Response('{"error":"invalid_grant"}', { status }),
      );

      await expect(getValidQboAccessToken(row)).rejects.toBeInstanceOf(
        AccountingReconnectRequiredError,
      );

      const stored = await reread();
      expect(stored.status).toBe("ERROR");
      expect(stored.lastError).toMatch(/Reconnect/);
      expect(stored.lastError).not.toContain("invalid_grant");

      // An ERROR connection is refused without touching the network again.
      fetchMock.mockClear();
      await expect(getValidQboAccessToken(stored)).rejects.toBeInstanceOf(
        AccountingConnectionNotConnectedError,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("marks ERROR when the stored tokens cannot be decrypted, without calling Intuit", async () => {
    // Garbage envelope.
    const garbled = await seed({ rawRefresh: "v1:AAAA:BBBB:CCCC" });
    await expect(getValidQboAccessToken(garbled)).rejects.toBeInstanceOf(
      AccountingReconnectRequiredError,
    );
    expect((await reread()).status).toBe("ERROR");

    // Valid envelope bound to ANOTHER company (wrong AAD) on a fresh access token.
    const foreign = await seed({
      rawAccess: encryptToken("x", `${randomUUID()}:QUICKBOOKS_ONLINE`),
      expiresInMs: 60 * 60 * 1000,
    });
    await expect(getValidQboAccessToken(foreign)).rejects.toBeInstanceOf(
      AccountingReconnectRequiredError,
    );
    expect((await reread()).status).toBe("ERROR");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does NOT mark ERROR when the encryption key is missing (operator problem)", async () => {
    const row = await seed({});
    delete process.env.ACCOUNTING_TOKEN_ENCRYPTION_KEY;
    await expect(getValidQboAccessToken(row)).rejects.toMatchObject({
      code: "ACCOUNTING_NOT_CONFIGURED",
    });
    process.env.ACCOUNTING_TOKEN_ENCRYPTION_KEY =
      TEST_ENV.ACCOUNTING_TOKEN_ENCRYPTION_KEY;
    expect((await reread()).status).toBe("CONNECTED");
  });

  it("keeps CONNECTED and the stored tokens on transient failures", async () => {
    const cases: Array<() => Promise<Response>> = [
      async () => new Response("", { status: 500 }),
      async () => new Response("", { status: 503 }),
      async () => new Response("", { status: 429 }),
      async () => new Response("", { status: 403 }),
      async () => new Response("not json", { status: 200 }),
      async () => new Response('{"access_token":""}', { status: 200 }),
      async () => {
        throw new Error("ECONNRESET");
      },
    ];
    for (const respond of cases) {
      const row = await seed({});
      fetchMock.mockReset();
      fetchMock.mockImplementation(respond);

      await expect(getValidQboAccessToken(row)).rejects.toBeInstanceOf(
        QboTransientError,
      );

      const stored = await reread();
      expect(stored.status).toBe("CONNECTED");
      expect(stored.accessTokenEncrypted).toBe(row.accessTokenEncrypted);
      expect(stored.refreshTokenEncrypted).toBe(row.refreshTokenEncrypted);
      expect(stored.lastError).toBeNull();
    }
  });

  it("shares ONE refresh between concurrent callers (single-flight)", async () => {
    const row = await seed({});
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return tokenResponse({ access: "shared-access", refresh: "shared-refresh" });
    });

    const results = await Promise.all([
      getValidQboAccessToken(row),
      getValidQboAccessToken(row),
      getValidQboAccessToken(row),
    ]);

    expect(results).toEqual(["shared-access", "shared-access", "shared-access"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not overwrite a concurrent refresh (compare-and-swap) and uses the winner's token", async () => {
    const row = await seed({});
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => {
      // Another process refreshes while our request is in flight.
      await prisma.accountingConnection.update({
        where: { id: row.id },
        data: {
          accessTokenEncrypted: encryptToken("winner-access", context),
          refreshTokenEncrypted: encryptToken("winner-refresh", context),
          accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
        },
      });
      return tokenResponse({ access: "loser-access", refresh: "loser-refresh" });
    });

    await expect(getValidQboAccessToken(row)).resolves.toBe("winner-access");

    const stored = await reread();
    expect(decryptToken(stored.accessTokenEncrypted!, context)).toBe("winner-access");
    expect(decryptToken(stored.refreshTokenEncrypted!, context)).toBe("winner-refresh");
  });

  it("does not mark ERROR when the rejection came from a refresh token another process already rotated", async () => {
    const row = await seed({});
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => {
      await prisma.accountingConnection.update({
        where: { id: row.id },
        data: {
          accessTokenEncrypted: encryptToken("winner-access", context),
          refreshTokenEncrypted: encryptToken("winner-refresh", context),
          accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
        },
      });
      return new Response('{"error":"invalid_grant"}', { status: 400 });
    });

    await expect(getValidQboAccessToken(row)).resolves.toBe("winner-access");
    expect((await reread()).status).toBe("CONNECTED");
  });

  it("never resurrects tokens on a connection disconnected mid-refresh", async () => {
    const row = await seed({});
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => {
      await prisma.accountingConnection.update({
        where: { id: row.id },
        data: {
          status: "DISCONNECTED",
          accessTokenEncrypted: null,
          refreshTokenEncrypted: null,
          accessTokenExpiresAt: null,
          refreshTokenExpiresAt: null,
        },
      });
      return tokenResponse({ access: "late-access", refresh: "late-refresh" });
    });

    await expect(getValidQboAccessToken(row)).rejects.toBeInstanceOf(
      AccountingConnectionNotConnectedError,
    );
    const stored = await reread();
    expect(stored.status).toBe("DISCONNECTED");
    expect(stored.accessTokenEncrypted).toBeNull();
    expect(stored.refreshTokenEncrypted).toBeNull();
  });
});
