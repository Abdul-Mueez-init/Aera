/**
 * Task 1.11a — Xero OAuth connection backend.
 *
 * Xero is never contacted: global `fetch` is replaced by a mock in every test.
 * Covers the connect URL and provider-bound state, the callback (state, owner
 * re-check, tenant lookup, encrypted storage with AAD, tenant change, static
 * HTML, log redaction), disconnect (wipe + best-effort removal at Xero), the
 * owner-only gates, the safe list, and getValidXeroAccessToken (rotation,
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
import { logger } from "../src/common/logger.js";
import {
  decryptToken,
  encryptToken,
} from "../src/common/crypto/token-cipher.js";
import { AccountingConnectionNotConnectedError } from "../src/modules/accounting/accounting-sync.errors.js";
import { AccountingReconnectRequiredError } from "../src/modules/accounting/qbo.service.js";
import {
  signOAuthState,
  signQboState,
  verifyOAuthState,
  verifyQboState,
} from "../src/modules/accounting/qbo.state.js";
import {
  XeroTransientError,
  pickXeroTenant,
} from "../src/modules/accounting/xero.oauth.js";
import {
  completeXeroConnection,
  getValidXeroAccessToken,
  xeroTokenContext,
} from "../src/modules/accounting/xero.service.js";

const app = buildApp();
const createdCompanyIds: string[] = [];

const ENV_KEYS = [
  "XERO_CLIENT_ID",
  "XERO_CLIENT_SECRET",
  "XERO_REDIRECT_URI",
  "QBO_CLIENT_ID",
  "QBO_CLIENT_SECRET",
  "QBO_REDIRECT_URI",
  "QBO_ENVIRONMENT",
  "ACCOUNTING_TOKEN_ENCRYPTION_KEY",
] as const;
type EnvKey = (typeof ENV_KEYS)[number];
const savedEnv: Partial<Record<EnvKey, string | undefined>> = {};
const TEST_ENV: Record<EnvKey, string> = {
  XERO_CLIENT_ID: "xero-test-client-id",
  XERO_CLIENT_SECRET: "xero-test-client-secret",
  XERO_REDIRECT_URI: "https://api.example.test/api/v1/accounting/xero/callback",
  QBO_CLIENT_ID: "test-client-id",
  QBO_CLIENT_SECRET: "test-client-secret",
  QBO_REDIRECT_URI:
    "https://api.example.test/api/v1/accounting/quickbooks/callback",
  QBO_ENVIRONMENT: "sandbox",
  ACCOUNTING_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
};

const TOKEN_URL = "https://identity.xero.com/connect/token";
const CONNECTIONS_URL = "https://api.xero.com/connections";
const CALLBACK = "/api/v1/accounting/xero/callback";
const QBO_CALLBACK = "/api/v1/accounting/quickbooks/callback";
const PROVIDER = "XERO" as const;
const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";
const EVENT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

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
  // Any call a test did not expect fails loudly instead of hitting Xero.
  fetchMock.mockRejectedValue(new Error("unexpected network call"));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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
  const email = `dispatcher-${uniqueSuffix("xero")}@example.com`;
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
    .post("/api/v1/accounting/xero/connect")
    .set(bearer(owner.accessToken));
  expect(res.status).toBe(200);
  const url = new URL(res.body.data.authorizeUrl as string);
  return {
    url,
    raw: res.body.data.authorizeUrl as string,
    state: url.searchParams.get("state") as string,
  };
}

/** A Xero-shaped access token: a JWT whose payload may carry the auth event. */
function jwt(eventId: string | null = EVENT_ID, nonce = "1") {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return [
    encode({ alg: "RS256" }),
    encode({ ...(eventId ? { authentication_event_id: eventId } : {}), nonce }),
    "signature",
  ].join(".");
}

function tokenResponse(opts: {
  access: string;
  refresh: string;
  expiresIn?: number;
}) {
  return new Response(
    JSON.stringify({
      id_token: "ignored",
      access_token: opts.access,
      refresh_token: opts.refresh,
      expires_in: opts.expiresIn ?? 1800,
      token_type: "Bearer",
      scope:
        "offline_access accounting.contacts accounting.invoices accounting.payments accounting.settings",
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

interface Conn {
  id: string;
  tenantId: string;
  tenantType: string;
  createdDateUtc?: string;
}

const org = (id: string, tenantId: string, createdDateUtc?: string): Conn => ({
  id,
  tenantId,
  tenantType: "ORGANISATION",
  createdDateUtc,
});

/** Routes the mock by URL, like Xero's two hosts would. */
function xeroApi(
  opts: {
    access?: string;
    refresh?: string;
    token?: () => Response;
    connections?: Conn[] | (() => Response);
    deleteStatus?: number;
  } = {},
) {
  return async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    if (target === TOKEN_URL) {
      return (
        opts.token?.() ??
        tokenResponse({
          access: opts.access ?? jwt(),
          refresh: opts.refresh ?? "refresh-1",
        })
      );
    }
    if (target.startsWith(`${CONNECTIONS_URL}/`)) {
      expect(init?.method).toBe("DELETE");
      return new Response(null, { status: opts.deleteStatus ?? 204 });
    }
    if (target.startsWith(CONNECTIONS_URL)) {
      if (typeof opts.connections === "function") return opts.connections();
      return new Response(
        JSON.stringify(
          opts.connections ?? [
            org("c0000000-0000-4000-8000-000000000001", TENANT_A),
          ],
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`unexpected url ${target}`);
  };
}

const callCalls = () =>
  fetchMock.mock.calls.map((call) => ({
    url: String(call[0]),
    init: (call[1] ?? {}) as RequestInit,
  }));

function callback(state: string, extra: Record<string, string> = {}) {
  return request(app)
    .get(CALLBACK)
    .query({ code: "auth-code-1", state, ...extra });
}

/**
 * Test setup: runs the real connect flow but calls the callback SERVICE
 * directly (global fetch is mocked), so setup does not consume the HTTP
 * callback's rate limit (30 per 15 min per IP). HTTP behaviour of the
 * callback is asserted in the tests that exercise it.
 */
async function connectViaFlow(
  owner: Owner,
  opts: {
    tenantId?: string;
    access?: string;
    refresh?: string;
    connections?: Conn[];
  } = {},
) {
  const { state } = await startFlow(owner);
  fetchMock.mockReset();
  fetchMock.mockImplementation(
    xeroApi({
      access: opts.access,
      refresh: opts.refresh,
      connections: opts.connections ?? [
        org("c0000000-0000-4000-8000-000000000001", opts.tenantId ?? TENANT_A),
      ],
    }),
  );
  const outcome = await completeXeroConnection({ code: "auth-code-1", state });
  expect(outcome).toEqual({ ok: true });
  fetchMock.mockReset();
  fetchMock.mockRejectedValue(new Error("unexpected network call"));
}

const connectionOf = (companyId: string) =>
  prisma.accountingConnection.findUnique({
    where: { companyId_provider: { companyId, provider: PROVIDER } },
  });

// ---- state: provider binding ---------------------------------------------------

describe("OAuth state provider binding", () => {
  const subject = { companyId: randomUUID(), userId: randomUUID() };

  it("verifies only for the provider it was issued for", () => {
    const xero = signOAuthState("XERO", subject);
    const qbo = signOAuthState("QUICKBOOKS_ONLINE", subject);
    expect(verifyOAuthState("XERO", xero)).toEqual(subject);
    expect(verifyOAuthState("QUICKBOOKS_ONLINE", qbo)).toEqual(subject);
    expect(verifyOAuthState("QUICKBOOKS_ONLINE", xero)).toBeNull();
    expect(verifyOAuthState("XERO", qbo)).toBeNull();
  });

  it("keeps the QuickBooks wrappers working", () => {
    expect(verifyQboState(signQboState(subject))).toEqual(subject);
    expect(verifyQboState(signOAuthState("XERO", subject))).toBeNull();
  });

  it("cannot be re-labelled: editing the provider in the payload breaks the signature", () => {
    const [payload, signature] = signOAuthState(
      "QUICKBOOKS_ONLINE",
      subject,
    ).split(".");
    const relabelled = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(payload!, "base64url").toString()),
        p: "XERO",
      }),
    ).toString("base64url");
    expect(verifyOAuthState("XERO", `${relabelled}.${signature}`)).toBeNull();
  });

  it("rejects a QuickBooks state on the Xero callback and the reverse, without any network call", async () => {
    const owner = await registerOwner("cross");
    const qboState = signQboState({
      companyId: owner.companyId,
      userId: owner.userId,
    });
    const xeroState = (await startFlow(owner)).state;

    const onXero = await callback(qboState);
    expect(onXero.status).toBe(400);
    const onQbo = await request(app)
      .get(QBO_CALLBACK)
      .query({ code: "c", realmId: "9130000001", state: xeroState });
    expect(onQbo.status).toBe(400);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(await connectionOf(owner.companyId)).toBeNull();
  });
});

// ---- connect ---------------------------------------------------------------

describe("POST /accounting/xero/connect", () => {
  it("returns a Xero authorize URL with scope, redirect and a signed state", async () => {
    const owner = await registerOwner("connect");
    const { url, raw, state } = await startFlow(owner);

    expect(url.origin + url.pathname).toBe(
      "https://login.xero.com/identity/connect/authorize",
    );
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe("xero-test-client-id");
    expect(url.searchParams.get("scope")).toBe(
      "offline_access accounting.contacts accounting.invoices accounting.payments accounting.settings",
    );
    // Scopes are separated by %20 on the wire, as Xero documents.
    expect(raw).toContain(
      "scope=offline_access%20accounting.contacts%20accounting.invoices%20accounting.payments%20accounting.settings",
    );
    expect(url.searchParams.get("redirect_uri")).toBe(
      TEST_ENV.XERO_REDIRECT_URI,
    );
    expect(verifyOAuthState("XERO", state)).toEqual({
      companyId: owner.companyId,
      userId: owner.userId,
    });
    expect(raw).not.toContain("xero-test-client-secret");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    "XERO_CLIENT_ID",
    "XERO_CLIENT_SECRET",
    "XERO_REDIRECT_URI",
  ] as const)(
    "answers 503 when %s is missing, and the rest of the API still works",
    async (variable) => {
      const owner = await registerOwner("noconfig");
      delete process.env[variable];

      const res = await request(app)
        .post("/api/v1/accounting/xero/connect")
        .set(bearer(owner.accessToken));
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe("ACCOUNTING_NOT_CONFIGURED");
      expect(res.body.error.message).toContain("Xero");
      expect(JSON.stringify(res.body)).not.toContain("XERO_");

      const list = await request(app)
        .get("/api/v1/accounting/connections")
        .set(bearer(owner.accessToken));
      expect(list.status).toBe(200);
    },
  );

  it("answers 503 for a non-https redirect (except loopback)", async () => {
    const owner = await registerOwner("badredirect");
    process.env.XERO_REDIRECT_URI = "http://api.example.test/cb";
    const bad = await request(app)
      .post("/api/v1/accounting/xero/connect")
      .set(bearer(owner.accessToken));
    expect(bad.status).toBe(503);

    process.env.XERO_REDIRECT_URI = "not a url";
    const garbage = await request(app)
      .post("/api/v1/accounting/xero/connect")
      .set(bearer(owner.accessToken));
    expect(garbage.status).toBe(503);

    process.env.XERO_REDIRECT_URI = "http://localhost:3000/cb";
    const local = await request(app)
      .post("/api/v1/accounting/xero/connect")
      .set(bearer(owner.accessToken));
    expect(local.status).toBe(200);
  });
});

// ---- access gates ------------------------------------------------------------

describe("owner-only gates", () => {
  const routes = [
    ["post", "/api/v1/accounting/xero/connect"],
    ["post", "/api/v1/accounting/xero/disconnect"],
  ] as const;

  it("rejects unauthenticated callers with 401", async () => {
    for (const [method, path] of routes) {
      const res = await request(app)[method](path);
      expect(res.status).toBe(401);
    }
  });

  it("rejects a dispatcher with 403 on every owner route and changes nothing", async () => {
    const owner = await registerOwner("gates");
    const dispatcher = await acceptedDispatcherToken(owner.accessToken);
    await connectViaFlow(owner);

    for (const [method, path] of routes) {
      const res = await request(app)[method](path).set(bearer(dispatcher));
      expect(res.status).toBe(403);
    }
    expect((await connectionOf(owner.companyId))?.status).toBe("CONNECTED");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ---- tenant choice: stored-organisation preference -------------------------------

describe("pickXeroTenant preference", () => {
  const oldest = org(
    "c0000000-0000-4000-8000-0000000000a1",
    TENANT_A,
    "2024-01-01T00:00:00",
  );
  const newer = org(
    "c0000000-0000-4000-8000-0000000000b1",
    TENANT_B,
    "2025-06-01T00:00:00",
  );

  it("returns the preferred ORGANISATION even when it is not the oldest", () => {
    expect(pickXeroTenant([oldest, newer], TENANT_B)?.tenantId).toBe(TENANT_B);
  });

  it("uses the oldest rule when the preferred tenant is absent, null or undefined", () => {
    const absent = "33333333-3333-4333-8333-333333333333";
    for (const preferred of [absent, null, undefined]) {
      expect(pickXeroTenant([newer, oldest], preferred)?.tenantId).toBe(
        TENANT_A,
      );
    }
  });

  it("never prefers a PRACTICE connection", () => {
    const practice: Conn = {
      id: "c0000000-0000-4000-8000-0000000000c1",
      tenantId: TENANT_B,
      tenantType: "PRACTICE",
    };
    expect(pickXeroTenant([oldest, practice], TENANT_B)?.tenantId).toBe(
      TENANT_A,
    );
  });
});

// ---- callback ----------------------------------------------------------------

describe("GET /accounting/xero/callback", () => {
  it("exchanges the code, fetches the tenant, stores tokens ENCRYPTED with AAD, returns static HTML", async () => {
    const owner = await registerOwner("cb-ok");
    const { state } = await startFlow(owner);
    const access = jwt(EVENT_ID, "ok");
    fetchMock.mockReset();
    fetchMock.mockImplementation(
      xeroApi({
        access,
        refresh: "refresh-1",
        connections: [org("c0000000-0000-4000-8000-000000000001", TENANT_A)],
      }),
    );

    const res = await callback(state, { scope: "x", session_state: "y" });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.text).toContain("Xero is connected");
    expect(res.text).not.toContain("auth-code-1");
    expect(res.text).not.toContain(TENANT_A);
    expect(res.text).not.toContain(state);

    const calls = callCalls();
    expect(calls).toHaveLength(2);
    // 1) code exchange: Basic auth, authorization_code form.
    expect(calls[0]!.url).toBe(TOKEN_URL);
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(
      `Basic ${Buffer.from("xero-test-client-id:xero-test-client-secret").toString("base64")}`,
    );
    const form = new URLSearchParams(calls[0]!.init.body as string);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe("auth-code-1");
    expect(form.get("redirect_uri")).toBe(TEST_ENV.XERO_REDIRECT_URI);
    // 2) tenant lookup: bearer token, narrowed to THIS consent's auth event.
    expect(calls[1]!.url).toBe(`${CONNECTIONS_URL}?authEventId=${EVENT_ID}`);
    expect(
      (calls[1]!.init.headers as Record<string, string>).Authorization,
    ).toBe(`Bearer ${access}`);

    const row = await connectionOf(owner.companyId);
    expect(row).not.toBeNull();
    expect(row!.status).toBe("CONNECTED");
    expect(row!.externalCompanyId).toBe(TENANT_A);
    expect(row!.connectedById).toBe(owner.userId);
    expect(row!.scopes).toBe(
      "offline_access accounting.contacts accounting.invoices accounting.payments accounting.settings",
    );
    expect(row!.lastError).toBeNull();
    expect(row!.accessTokenExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    // Xero states no refresh lifetime; the documented 60 days is stored.
    const refreshDays =
      (row!.refreshTokenExpiresAt!.getTime() - Date.now()) / 86_400_000;
    expect(refreshDays).toBeGreaterThan(59);
    expect(refreshDays).toBeLessThanOrEqual(60);

    // Ciphertext, not plaintext.
    expect(row!.accessTokenEncrypted).toMatch(/^v1:/);
    expect(row!.accessTokenEncrypted).not.toContain(access);
    expect(row!.refreshTokenEncrypted).not.toContain("refresh-1");

    // Right AAD decrypts; wrong AAD (other company / other provider) fails.
    const context = `${owner.companyId}:XERO`;
    expect(context).toBe(xeroTokenContext(owner.companyId));
    expect(decryptToken(row!.accessTokenEncrypted!, context)).toBe(access);
    expect(decryptToken(row!.refreshTokenEncrypted!, context)).toBe(
      "refresh-1",
    );
    expect(() =>
      decryptToken(row!.accessTokenEncrypted!, `${randomUUID()}:XERO`),
    ).toThrow();
    expect(() =>
      decryptToken(
        row!.accessTokenEncrypted!,
        `${owner.companyId}:QUICKBOOKS_ONLINE`,
      ),
    ).toThrow();
  });

  it("asks /connections without a filter when the token carries no auth event", async () => {
    const owner = await registerOwner("cb-noevent");
    const { state } = await startFlow(owner);
    fetchMock.mockReset();
    fetchMock.mockImplementation(xeroApi({ access: jwt(null) }));

    expect((await callback(state)).status).toBe(200);
    expect(callCalls()[1]!.url).toBe(CONNECTIONS_URL);

    // An opaque (non-JWT) token behaves the same.
    const second = await registerOwner("cb-opaque");
    const secondState = (await startFlow(second)).state;
    fetchMock.mockReset();
    fetchMock.mockImplementation(xeroApi({ access: "opaque-token" }));
    expect((await callback(secondState)).status).toBe(200);
    expect(callCalls()[1]!.url).toBe(CONNECTIONS_URL);
  });

  it("picks the oldest ORGANISATION tenant and ignores PRACTICE connections", async () => {
    const owner = await registerOwner("cb-multi");
    await connectViaFlow(owner, {
      connections: [
        {
          id: "c0000000-0000-4000-8000-0000000000aa",
          tenantId: "99999999-9999-4999-8999-999999999999",
          tenantType: "PRACTICE",
          createdDateUtc: "2020-01-01T00:00:00",
        },
        org(
          "c0000000-0000-4000-8000-0000000000bb",
          TENANT_B,
          "2025-06-01T00:00:00",
        ),
        org(
          "c0000000-0000-4000-8000-0000000000cc",
          TENANT_A,
          "2024-01-01T00:00:00",
        ),
      ],
    });
    expect((await connectionOf(owner.companyId))!.externalCompanyId).toBe(
      TENANT_A,
    );
  });

  /**
   * Routes the mock like Xero: GET /connections WITH ?authEventId= answers
   * `narrowed`, without it `all`. A re-consent to an already-linked
   * organisation leaves the narrowed list empty while `all` still has it.
   * The service is called directly (like connectViaFlow) so these tests do not
   * consume the HTTP callback's rate limit.
   */
  function consentAwareApi(
    access: string,
    narrowed: Conn[],
    all: Conn[] | (() => Response),
  ) {
    const base = xeroApi({ access });
    return async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      const isList =
        target.startsWith(CONNECTIONS_URL) &&
        !target.startsWith(`${CONNECTIONS_URL}/`);
      if (!isList) return base(url, init);
      const list = target.includes("authEventId=") ? narrowed : all;
      if (typeof list === "function") return list();
      return new Response(JSON.stringify(list), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
  }

  const urlsCalled = () => callCalls().map((call) => call.url);
  const NARROWED_URL = `${CONNECTIONS_URL}?authEventId=${EVENT_ID}`;

  it("re-consent: falls back to the unfiltered list when the narrowed list is empty", async () => {
    const owner = await registerOwner("cb-reconsent");
    const { state } = await startFlow(owner);
    const access = jwt(EVENT_ID, "reconsent");
    fetchMock.mockReset();
    fetchMock.mockImplementation(
      consentAwareApi(
        access,
        [],
        [org("c0000000-0000-4000-8000-000000000001", TENANT_A)],
      ),
    );

    const outcome = await completeXeroConnection({
      code: "auth-code-1",
      state,
    });

    expect(outcome).toEqual({ ok: true });
    expect(urlsCalled()).toEqual([TOKEN_URL, NARROWED_URL, CONNECTIONS_URL]);
    const row = await connectionOf(owner.companyId);
    expect(row!.status).toBe("CONNECTED");
    expect(row!.externalCompanyId).toBe(TENANT_A);
    expect(
      decryptToken(
        row!.accessTokenEncrypted!,
        xeroTokenContext(owner.companyId),
      ),
    ).toBe(access);
  });

  it("falls back when the narrowed list has only PRACTICE connections", async () => {
    const owner = await registerOwner("cb-fb-practice");
    const { state } = await startFlow(owner);
    fetchMock.mockReset();
    fetchMock.mockImplementation(
      consentAwareApi(
        jwt(EVENT_ID, "fb-practice"),
        [
          {
            id: "c0000000-0000-4000-8000-0000000000aa",
            tenantId: TENANT_B,
            tenantType: "PRACTICE",
          },
        ],
        [org("c0000000-0000-4000-8000-000000000001", TENANT_A)],
      ),
    );

    expect(
      await completeXeroConnection({ code: "auth-code-1", state }),
    ).toEqual({ ok: true });
    expect(urlsCalled()).toEqual([TOKEN_URL, NARROWED_URL, CONNECTIONS_URL]);
    expect((await connectionOf(owner.companyId))!.externalCompanyId).toBe(
      TENANT_A,
    );
  });

  it("does not call the unfiltered list when the narrowed list has an ORGANISATION", async () => {
    const owner = await registerOwner("cb-fb-skip");
    const { state } = await startFlow(owner);
    fetchMock.mockReset();
    fetchMock.mockImplementation(
      consentAwareApi(
        jwt(EVENT_ID, "fb-skip"),
        [org("c0000000-0000-4000-8000-000000000001", TENANT_A)],
        [org("c0000000-0000-4000-8000-0000000000bb", TENANT_B)],
      ),
    );

    expect(
      await completeXeroConnection({ code: "auth-code-1", state }),
    ).toEqual({ ok: true });
    expect(urlsCalled()).toEqual([TOKEN_URL, NARROWED_URL]);
    expect((await connectionOf(owner.companyId))!.externalCompanyId).toBe(
      TENANT_A,
    );
  });

  it("fallback keeps the organisation already stored for the company, not the oldest", async () => {
    const owner = await registerOwner("cb-fb-prefer");
    await connectViaFlow(owner, { tenantId: TENANT_B });
    const { state } = await startFlow(owner);
    fetchMock.mockReset();
    fetchMock.mockImplementation(
      consentAwareApi(
        jwt(EVENT_ID, "fb-prefer"),
        [],
        [
          org(
            "c0000000-0000-4000-8000-0000000000a1",
            TENANT_A,
            "2024-01-01T00:00:00",
          ),
          org(
            "c0000000-0000-4000-8000-0000000000b1",
            TENANT_B,
            "2025-06-01T00:00:00",
          ),
        ],
      ),
    );

    expect(
      await completeXeroConnection({ code: "auth-code-1", state }),
    ).toEqual({ ok: true });
    expect((await connectionOf(owner.companyId))!.externalCompanyId).toBe(
      TENANT_B,
    );
  });

  it("fallback uses the oldest rule when the stored organisation is not in the list", async () => {
    const owner = await registerOwner("cb-fb-oldest");
    await connectViaFlow(owner, { tenantId: TENANT_B });
    const { state } = await startFlow(owner);
    fetchMock.mockReset();
    fetchMock.mockImplementation(
      consentAwareApi(
        jwt(EVENT_ID, "fb-oldest"),
        [],
        [
          org(
            "c0000000-0000-4000-8000-0000000000c1",
            "33333333-3333-4333-8333-333333333333",
            "2025-01-01T00:00:00",
          ),
          org(
            "c0000000-0000-4000-8000-0000000000a1",
            TENANT_A,
            "2024-01-01T00:00:00",
          ),
        ],
      ),
    );

    expect(
      await completeXeroConnection({ code: "auth-code-1", state }),
    ).toEqual({ ok: true });
    expect((await connectionOf(owner.companyId))!.externalCompanyId).toBe(
      TENANT_A,
    );
  });

  it("answers NO_ORGANISATION and stores nothing only when the unfiltered list has none either", async () => {
    const owner = await registerOwner("cb-fb-none");
    const { state } = await startFlow(owner);
    fetchMock.mockReset();
    fetchMock.mockImplementation(
      consentAwareApi(jwt(EVENT_ID, "fb-none"), [], []),
    );

    expect(
      await completeXeroConnection({ code: "auth-code-1", state }),
    ).toEqual({ ok: false, reason: "NO_ORGANISATION" });
    expect(urlsCalled()).toEqual([TOKEN_URL, NARROWED_URL, CONNECTIONS_URL]);
    expect(await connectionOf(owner.companyId)).toBeNull();
  });

  it("makes no second /connections call when the token has no auth event", async () => {
    const owner = await registerOwner("cb-fb-noevent");
    const { state } = await startFlow(owner);
    fetchMock.mockReset();
    fetchMock.mockImplementation(consentAwareApi(jwt(null), [], []));

    expect(
      await completeXeroConnection({ code: "auth-code-1", state }),
    ).toEqual({ ok: false, reason: "NO_ORGANISATION" });
    expect(urlsCalled()).toEqual([TOKEN_URL, CONNECTIONS_URL]);
    expect(await connectionOf(owner.companyId)).toBeNull();
  });

  it("answers PROVIDER_UNAVAILABLE and stores nothing when the fallback call fails", async () => {
    const owner = await registerOwner("cb-fb-fail");
    const { state } = await startFlow(owner);
    fetchMock.mockReset();
    fetchMock.mockImplementation(
      consentAwareApi(
        jwt(EVENT_ID, "fb-fail"),
        [],
        () => new Response("", { status: 500 }),
      ),
    );

    expect(
      await completeXeroConnection({ code: "auth-code-1", state }),
    ).toEqual({ ok: false, reason: "PROVIDER_UNAVAILABLE" });
    expect(await connectionOf(owner.companyId)).toBeNull();
  });

  it("stores nothing when Xero returns no ORGANISATION (400) or /connections fails (502)", async () => {
    const owner = await registerOwner("cb-notenant");
    const { state } = await startFlow(owner);

    fetchMock.mockReset();
    fetchMock.mockImplementation(xeroApi({ connections: [] }));
    const none = await callback(state);
    expect(none.status).toBe(400);
    expect(none.text).toContain("organisation");

    fetchMock.mockReset();
    fetchMock.mockImplementation(
      xeroApi({
        connections: [
          {
            id: "c0000000-0000-4000-8000-0000000000aa",
            tenantId: TENANT_A,
            tenantType: "PRACTICE",
          },
        ],
      }),
    );
    expect((await callback(state)).status).toBe(400);

    for (const respond of [
      () => new Response("", { status: 500 }),
      () => new Response("", { status: 429 }),
      () => new Response("not json", { status: 200 }),
      () => new Response('[{"tenantId":"x y"}]', { status: 200 }),
      () => new Response("", { status: 401 }),
    ]) {
      fetchMock.mockReset();
      fetchMock.mockImplementation(xeroApi({ connections: respond }));
      expect((await callback(state)).status).toBe(502);
    }

    expect(await connectionOf(owner.companyId)).toBeNull();
  });

  it("rejects a tampered state with 400 and does not spend the code", async () => {
    const owner = await registerOwner("cb-tamper");
    const { state } = await startFlow(owner);
    const [payload, signature] = state.split(".");
    const forgedPayload = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(payload!, "base64url").toString()),
        cid: randomUUID(),
      }),
    ).toString("base64url");

    for (const bad of [
      `${forgedPayload}.${signature}`,
      `${payload}.AAAA`,
      "junk",
    ]) {
      const res = await callback(bad);
      expect(res.status).toBe(400);
      expect(res.headers["content-type"]).toContain("text/html");
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await connectionOf(owner.companyId)).toBeNull();
  });

  it("rejects an expired state with 400", async () => {
    const owner = await registerOwner("cb-expired");
    const old = signOAuthState(
      "XERO",
      { companyId: owner.companyId, userId: owner.userId },
      new Date(Date.now() - 11 * 60 * 1000),
    );
    expect((await callback(old)).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await connectionOf(owner.companyId)).toBeNull();
  });

  it("rejects a missing code, a declined consent, or repeated params with 400", async () => {
    const owner = await registerOwner("cb-shape");
    const { state } = await startFlow(owner);
    const noCode = await request(app).get(CALLBACK).query({ state });
    expect(noCode.status).toBe(400);
    const declined = await request(app)
      .get(CALLBACK)
      .query({ error: "access_denied", state });
    expect(declined.status).toBe(400);
    expect(declined.text).not.toContain("access_denied");
    const repeated = await request(app).get(
      `${CALLBACK}?code=a&code=b&state=${state}`,
    );
    expect(repeated.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a state whose user was demoted, suspended or deactivated since (403)", async () => {
    const demoted = await registerOwner("cb-demoted");
    const demotedState = (await startFlow(demoted)).state;
    await prisma.companyMember.update({
      where: {
        companyId_userId: {
          companyId: demoted.companyId,
          userId: demoted.userId,
        },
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

  it("maps Xero rejection to 400 and a Xero outage to 502, storing nothing", async () => {
    const owner = await registerOwner("cb-xero-fail");
    const { state } = await startFlow(owner);

    fetchMock.mockReset();
    fetchMock.mockImplementation(
      async () => new Response("{}", { status: 400 }),
    );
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

    delete process.env.XERO_CLIENT_ID;
    const noConfig = await callback(state);
    expect(noConfig.status).toBe(503);
    expect(noConfig.text).toContain("Xero");
    process.env.XERO_CLIENT_ID = TEST_ENV.XERO_CLIENT_ID;

    delete process.env.ACCOUNTING_TOKEN_ENCRYPTION_KEY;
    expect((await callback(state)).status).toBe(503);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(await connectionOf(owner.companyId)).toBeNull();
  });

  it("purges mappings when the Xero organisation changes, keeps them for the same one", async () => {
    const owner = await registerOwner("cb-tenant");
    await connectViaFlow(owner, { tenantId: TENANT_A });
    const connection = (await connectionOf(owner.companyId))!;
    await prisma.accountingExternalMapping.create({
      data: {
        companyId: owner.companyId,
        connectionId: connection.id,
        entityType: "CUSTOMER",
        localId: randomUUID(),
        externalId: "XR-1",
      },
    });
    await prisma.accountingConnection.update({
      where: { id: connection.id },
      data: { lastSyncAt: new Date() },
    });
    const mappingCount = () =>
      prisma.accountingExternalMapping.count({
        where: { companyId: owner.companyId },
      });

    // Same tenant: mapping and sync history survive; tokens are replaced.
    await connectViaFlow(owner, {
      tenantId: TENANT_A,
      access: jwt(EVENT_ID, "2"),
      refresh: "r2",
    });
    expect(await mappingCount()).toBe(1);
    const same = (await connectionOf(owner.companyId))!;
    expect(same.id).toBe(connection.id);
    expect(same.lastSyncAt).not.toBeNull();
    expect(
      decryptToken(
        same.refreshTokenEncrypted!,
        xeroTokenContext(owner.companyId),
      ),
    ).toBe("r2");

    // Different tenant: all mappings go, sync history resets.
    await connectViaFlow(owner, {
      tenantId: TENANT_B,
      access: jwt(EVENT_ID, "3"),
      refresh: "r3",
    });
    expect(await mappingCount()).toBe(0);
    const changed = (await connectionOf(owner.companyId))!;
    expect(changed.externalCompanyId).toBe(TENANT_B);
    expect(changed.lastSyncAt).toBeNull();
    expect(changed.status).toBe("CONNECTED");
  });

  it("never logs the callback query string (code, state), and the QuickBooks path stays redacted", async () => {
    const owner = await registerOwner("cb-log");
    const { state } = await startFlow(owner);
    fetchMock.mockReset();
    fetchMock.mockImplementation(xeroApi());
    const info = vi.spyOn(logger, "info");
    const warn = vi.spyOn(logger, "warn");
    const error = vi.spyOn(logger, "error");

    expect((await callback(state)).status).toBe(200);
    await request(app).get(QBO_CALLBACK).query({
      code: "qbo-secret-code",
      realmId: "1",
      state: "qbo-secret-state",
    });
    await new Promise((resolve) => setTimeout(resolve, 100));

    const paths = info.mock.calls
      .map((call) => (call[0] as { path?: string }).path)
      .filter(
        (path): path is string =>
          typeof path === "string" && path.includes("callback"),
      );
    expect(paths).toContain(CALLBACK);
    expect(paths).toContain(QBO_CALLBACK);
    const everything = JSON.stringify([
      ...info.mock.calls,
      ...warn.mock.calls,
      ...error.mock.calls,
    ]);
    expect(everything).not.toContain("auth-code-1");
    expect(everything).not.toContain(state);
    expect(everything).not.toContain("qbo-secret-code");
    expect(everything).not.toContain("qbo-secret-state");
  });
});

// ---- list --------------------------------------------------------------------

describe("GET /accounting/connections (Xero rows)", () => {
  it("returns safe fields only and never any token material", async () => {
    const owner = await registerOwner("list");
    const access = jwt(EVENT_ID, "secret-access-xyz");
    await connectViaFlow(owner, { access, refresh: "secret-refresh-xyz" });

    const res = await request(app)
      .get("/api/v1/accounting/connections")
      .set(bearer(owner.accessToken));
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].provider).toBe("XERO");
    expect(res.body.data[0].externalCompanyId).toBe(TENANT_A);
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
    expect(text).not.toContain(access);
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

describe("POST /accounting/xero/disconnect", () => {
  const CONNECTION_ID = "c0000000-0000-4000-8000-0000000000dd";

  it("wipes tokens, removes the connection at Xero, keeps tenant and mappings", async () => {
    const owner = await registerOwner("disc");
    await connectViaFlow(owner, {
      tenantId: TENANT_A,
      refresh: "refresh-to-revoke",
    });
    const connection = (await connectionOf(owner.companyId))!;
    await prisma.accountingExternalMapping.create({
      data: {
        companyId: owner.companyId,
        connectionId: connection.id,
        entityType: "INVOICE",
        localId: randomUUID(),
        externalId: "XR-9",
      },
    });
    fetchMock.mockReset();
    fetchMock.mockImplementation(
      xeroApi({
        access: jwt(EVENT_ID, "disc"),
        refresh: "rotated-refresh",
        connections: [
          org("c0000000-0000-4000-8000-0000000000ee", TENANT_B),
          org(CONNECTION_ID, TENANT_A),
        ],
      }),
    );

    const res = await request(app)
      .post("/api/v1/accounting/xero/disconnect")
      .set(bearer(owner.accessToken));

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("DISCONNECTED");
    expect(JSON.stringify(res.body)).not.toMatch(
      /Encrypted|refresh-to-revoke|rotated-refresh/,
    );

    // Refresh with the stored token, list, then delete ONLY our tenant's connection.
    const calls = callCalls();
    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      `POST ${TOKEN_URL}`,
      `GET ${CONNECTIONS_URL}`,
      `DELETE ${CONNECTIONS_URL}/${CONNECTION_ID}`,
    ]);
    const form = new URLSearchParams(calls[0]!.init.body as string);
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("refresh_token")).toBe("refresh-to-revoke");

    const row = (await connectionOf(owner.companyId))!;
    expect(row.status).toBe("DISCONNECTED");
    expect(row.accessTokenEncrypted).toBeNull();
    expect(row.refreshTokenEncrypted).toBeNull();
    expect(row.accessTokenExpiresAt).toBeNull();
    expect(row.refreshTokenExpiresAt).toBeNull();
    expect(row.scopes).toBeNull();
    expect(row.externalCompanyId).toBe(TENANT_A);
    expect(
      await prisma.accountingExternalMapping.count({
        where: { companyId: owner.companyId },
      }),
    ).toBe(1);
  });

  it("still wipes when Xero is unreachable, rejects the token, or no longer lists the tenant; and is idempotent", async () => {
    // Unreachable.
    const offline = await registerOwner("disc-offline");
    await connectViaFlow(offline);
    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new Error("offline"));
    const first = await request(app)
      .post("/api/v1/accounting/xero/disconnect")
      .set(bearer(offline.accessToken));
    expect(first.status).toBe(200);
    expect(
      (await connectionOf(offline.companyId))!.refreshTokenEncrypted,
    ).toBeNull();
    fetchMock.mockClear();
    const second = await request(app)
      .post("/api/v1/accounting/xero/disconnect")
      .set(bearer(offline.accessToken));
    expect(second.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled(); // nothing left to remove

    // Refresh token already dead at Xero: no connections call, no delete.
    const dead = await registerOwner("disc-dead");
    await connectViaFlow(dead);
    fetchMock.mockReset();
    fetchMock.mockImplementation(
      async () => new Response("{}", { status: 400 }),
    );
    expect(
      (
        await request(app)
          .post("/api/v1/accounting/xero/disconnect")
          .set(bearer(dead.accessToken))
      ).status,
    ).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await connectionOf(dead.companyId))!.status).toBe("DISCONNECTED");

    // Tenant not in Xero's list any more: nothing to delete.
    const gone = await registerOwner("disc-gone");
    await connectViaFlow(gone);
    fetchMock.mockReset();
    fetchMock.mockImplementation(
      xeroApi({
        connections: [org("c0000000-0000-4000-8000-0000000000ee", TENANT_B)],
      }),
    );
    expect(
      (
        await request(app)
          .post("/api/v1/accounting/xero/disconnect")
          .set(bearer(gone.accessToken))
      ).status,
    ).toBe(200);
    expect(callCalls().some((c) => c.init.method === "DELETE")).toBe(false);
  });

  it("works even when XERO_* is not configured, and 404s when never connected", async () => {
    const owner = await registerOwner("disc-noconfig");
    const never = await request(app)
      .post("/api/v1/accounting/xero/disconnect")
      .set(bearer(owner.accessToken));
    expect(never.status).toBe(404);
    expect(never.body.error.code).toBe("ACCOUNTING_CONNECTION_NOT_FOUND");

    await connectViaFlow(owner);
    delete process.env.XERO_CLIENT_ID;
    const res = await request(app)
      .post("/api/v1/accounting/xero/disconnect")
      .set(bearer(owner.accessToken));
    expect(res.status).toBe(200);
    expect((await connectionOf(owner.companyId))!.status).toBe("DISCONNECTED");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("only ever touches the caller's own connection", async () => {
    const a = await registerOwner("disc-a");
    const b = await registerOwner("disc-b");
    await connectViaFlow(a);

    const res = await request(app)
      .post("/api/v1/accounting/xero/disconnect")
      .set(bearer(b.accessToken));
    expect(res.status).toBe(404);
    expect((await connectionOf(a.companyId))!.status).toBe("CONNECTED");
  });
});

// ---- getValidXeroAccessToken ------------------------------------------------------

describe("getValidXeroAccessToken", () => {
  let owner: Owner;
  let context: string;

  beforeAll(async () => {
    owner = await registerOwner("token");
    context = xeroTokenContext(owner.companyId);
  });

  async function seed(
    opts: {
      access?: string;
      refresh?: string;
      expiresInMs?: number;
      rawAccess?: string;
      rawRefresh?: string;
      tenantId?: string | null;
    } = {},
  ) {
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
        externalCompanyId:
          opts.tenantId === undefined ? TENANT_A : opts.tenantId,
        accessTokenEncrypted:
          opts.rawAccess ?? encryptToken(opts.access ?? "old-access", context),
        refreshTokenEncrypted:
          opts.rawRefresh ??
          encryptToken(opts.refresh ?? "old-refresh", context),
        accessTokenExpiresAt: new Date(
          Date.now() + (opts.expiresInMs ?? -60_000),
        ),
        refreshTokenExpiresAt: new Date(Date.now() + 86_400_000),
        scopes:
          "offline_access accounting.contacts accounting.invoices accounting.payments accounting.settings",
        connectedById: owner.userId,
      },
    });
  }

  const reread = () => connectionOf(owner.companyId).then((r) => r!);
  const refreshResponse = (access: string, refresh: string) => () =>
    tokenResponse({ access, refresh });

  it("returns the stored token and tenant without any network call while it is fresh", async () => {
    const row = await seed({ expiresInMs: 30 * 60 * 1000 });
    await expect(getValidXeroAccessToken(row)).resolves.toEqual({
      accessToken: "old-access",
      tenantId: TENANT_A,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refreshes an expired token, rotates BOTH tokens and persists them", async () => {
    const row = await seed({});
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () =>
      refreshResponse("new-access", "new-refresh")(),
    );

    await expect(getValidXeroAccessToken(row)).resolves.toEqual({
      accessToken: "new-access",
      tenantId: TENANT_A,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(TOKEN_URL);
    const form = new URLSearchParams(init.body as string);
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("refresh_token")).toBe("old-refresh");

    const stored = await reread();
    expect(stored.status).toBe("CONNECTED");
    expect(decryptToken(stored.accessTokenEncrypted!, context)).toBe(
      "new-access",
    );
    expect(decryptToken(stored.refreshTokenEncrypted!, context)).toBe(
      "new-refresh",
    );
    expect(stored.accessTokenExpiresAt!.getTime()).toBeGreaterThan(
      Date.now() + 25 * 60_000,
    );
    // The 60-day clock restarts with every rotation.
    expect(stored.refreshTokenExpiresAt!.getTime()).toBeGreaterThan(
      Date.now() + 59 * 86_400_000,
    );
    expect(stored.lastError).toBeNull();

    // The rotated pair is what the next refresh spends.
    const next = await seed({ access: "x", refresh: "new-refresh" });
    expect(next.externalCompanyId).toBe(TENANT_A);
  });

  it("refreshes when less than the safety margin remains", async () => {
    const row = await seed({ expiresInMs: 2 * 60_000 });
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () =>
      refreshResponse("margin-access", "margin-refresh")(),
    );
    await expect(getValidXeroAccessToken(row)).resolves.toMatchObject({
      accessToken: "margin-access",
    });
  });

  it.each([400, 401])(
    "marks the connection ERROR on a definitive %i rejection",
    async (status) => {
      const row = await seed({});
      fetchMock.mockReset();
      fetchMock.mockImplementation(
        async () => new Response('{"error":"invalid_grant"}', { status }),
      );

      const failure = await getValidXeroAccessToken(row).catch(
        (e: unknown) => e,
      );
      expect(failure).toBeInstanceOf(AccountingReconnectRequiredError);
      expect((failure as Error).message).toContain("Xero");

      const stored = await reread();
      expect(stored.status).toBe("ERROR");
      expect(stored.lastError).toMatch(/Reconnect Xero/);
      expect(stored.lastError).not.toContain("invalid_grant");

      // An ERROR connection is refused without touching the network again.
      fetchMock.mockClear();
      await expect(getValidXeroAccessToken(stored)).rejects.toBeInstanceOf(
        AccountingConnectionNotConnectedError,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("marks ERROR when the stored tokens cannot be decrypted, without calling Xero", async () => {
    const garbled = await seed({ rawRefresh: "v1:AAAA:BBBB:CCCC" });
    await expect(getValidXeroAccessToken(garbled)).rejects.toBeInstanceOf(
      AccountingReconnectRequiredError,
    );
    expect((await reread()).status).toBe("ERROR");

    // Valid envelope bound to ANOTHER provider/company (wrong AAD) on a fresh access token.
    for (const foreignContext of [
      `${randomUUID()}:XERO`,
      `${owner.companyId}:QUICKBOOKS_ONLINE`,
    ]) {
      const foreign = await seed({
        rawAccess: encryptToken("x", foreignContext),
        expiresInMs: 30 * 60 * 1000,
      });
      await expect(getValidXeroAccessToken(foreign)).rejects.toBeInstanceOf(
        AccountingReconnectRequiredError,
      );
      expect((await reread()).status).toBe("ERROR");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("marks ERROR (no network) when a CONNECTED row has no tenant", async () => {
    const row = await seed({ tenantId: null, expiresInMs: 30 * 60 * 1000 });
    await expect(getValidXeroAccessToken(row)).rejects.toBeInstanceOf(
      AccountingReconnectRequiredError,
    );
    expect((await reread()).status).toBe("ERROR");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does NOT mark ERROR when the encryption key or XERO_* is missing (operator problems)", async () => {
    const row = await seed({});
    delete process.env.ACCOUNTING_TOKEN_ENCRYPTION_KEY;
    await expect(getValidXeroAccessToken(row)).rejects.toMatchObject({
      code: "ACCOUNTING_NOT_CONFIGURED",
    });
    process.env.ACCOUNTING_TOKEN_ENCRYPTION_KEY =
      TEST_ENV.ACCOUNTING_TOKEN_ENCRYPTION_KEY;

    delete process.env.XERO_CLIENT_SECRET;
    await expect(getValidXeroAccessToken(row)).rejects.toMatchObject({
      code: "ACCOUNTING_NOT_CONFIGURED",
    });
    process.env.XERO_CLIENT_SECRET = TEST_ENV.XERO_CLIENT_SECRET;

    expect((await reread()).status).toBe("CONNECTED");
    expect(fetchMock).not.toHaveBeenCalled();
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

      const failure = await getValidXeroAccessToken(row).catch(
        (e: unknown) => e,
      );
      expect(failure).toBeInstanceOf(XeroTransientError);
      expect((failure as Error).message).toContain("Xero");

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
      return tokenResponse({
        access: "shared-access",
        refresh: "shared-refresh",
      });
    });

    const results = await Promise.all([
      getValidXeroAccessToken(row),
      getValidXeroAccessToken(row),
      getValidXeroAccessToken(row),
    ]);

    expect(results.map((r) => r.accessToken)).toEqual([
      "shared-access",
      "shared-access",
      "shared-access",
    ]);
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
          accessTokenExpiresAt: new Date(Date.now() + 1_800_000),
        },
      });
      return tokenResponse({
        access: "loser-access",
        refresh: "loser-refresh",
      });
    });

    await expect(getValidXeroAccessToken(row)).resolves.toMatchObject({
      accessToken: "winner-access",
    });

    const stored = await reread();
    expect(decryptToken(stored.accessTokenEncrypted!, context)).toBe(
      "winner-access",
    );
    expect(decryptToken(stored.refreshTokenEncrypted!, context)).toBe(
      "winner-refresh",
    );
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
          accessTokenExpiresAt: new Date(Date.now() + 1_800_000),
        },
      });
      return new Response('{"error":"invalid_grant"}', { status: 400 });
    });

    await expect(getValidXeroAccessToken(row)).resolves.toMatchObject({
      accessToken: "winner-access",
    });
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

    await expect(getValidXeroAccessToken(row)).rejects.toBeInstanceOf(
      AccountingConnectionNotConnectedError,
    );
    const stored = await reread();
    expect(stored.status).toBe("DISCONNECTED");
    expect(stored.accessTokenEncrypted).toBeNull();
    expect(stored.refreshTokenEncrypted).toBeNull();
  });

  it("refuses a QuickBooks connection row", async () => {
    const row = await seed({});
    await expect(
      getValidXeroAccessToken({ ...row, provider: "QUICKBOOKS_ONLINE" }),
    ).rejects.toThrow(/requires a Xero connection/);
  });
});
