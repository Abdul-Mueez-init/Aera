/**
 * Task 1.11a — HTTP calls to Xero's identity and connections endpoints (token
 * exchange, token refresh, list/delete connections). Uses the global `fetch`
 * only; no Xero SDK.
 *
 * Outcome model, so callers can apply the approved failure policy (identical
 * to qbo.oauth.ts):
 *   - `{ kind: "ok" }`        the endpoint issued tokens.
 *   - `{ kind: "rejected" }`  DEFINITIVE rejection: HTTP 400 or 401.
 *   - throws XeroTransientError  anything else (network error, timeout, 429,
 *     5xx, any other status, an unreadable body) — callers must not treat it
 *     as "the connection is dead".
 *
 * Secrecy: request bodies, response bodies, tokens, the client secret and the
 * Basic header never reach a log line or an error message here. The only
 * context kept on an error is a fixed `reason` code.
 */
import { z } from "zod";
import { AppError } from "../../common/errors.js";
import {
  XERO_DEFAULT_ENDPOINTS,
  XERO_REFRESH_TOKEN_LIFETIME_MS,
  type XeroConfig,
  type XeroEndpoints,
} from "./xero.config.js";

/** Injection points for tests; every field is optional. */
export interface XeroDeps {
  /** Defaults to the global `fetch`, resolved at call time. */
  fetchImpl?: typeof fetch;
  endpoints?: XeroEndpoints;
  now?: () => Date;
  /** Skips reading XERO_* from process.env. */
  config?: XeroConfig;
  timeoutMs?: number;
}

export const XERO_DEFAULT_TIMEOUT_MS = 10_000;

export type XeroTransientReason =
  | "network"
  | "rate_limited"
  | "server_error"
  | "unexpected_status"
  | "bad_response";

/** Xero could not be reached or answered unusably; retrying may work. */
export class XeroTransientError extends AppError {
  constructor(public readonly reason: XeroTransientReason) {
    super(
      "ACCOUNTING_PROVIDER_UNAVAILABLE",
      "Xero is temporarily unavailable. Try again shortly.",
      502,
    );
    this.name = "XeroTransientError";
  }
}

export interface XeroTokenSet {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: Date;
  /** Xero does not return it; computed from the documented 60-day lifetime. */
  refreshTokenExpiresAt: Date;
}

export type XeroTokenResult =
  { kind: "ok"; tokens: XeroTokenSet } | { kind: "rejected" };

const tokenResponseSchema = z.object({
  access_token: z.string().min(1).max(8192),
  refresh_token: z.string().min(1).max(8192),
  expires_in: z.number().positive().finite(),
});

const IDENTIFIER = /^[A-Za-z0-9-]{1,64}$/;

const connectionsSchema = z.array(
  z.object({
    id: z.string().regex(IDENTIFIER),
    tenantId: z.string().regex(IDENTIFIER),
    tenantType: z.string().max(64),
    createdDateUtc: z.string().max(64).optional(),
  }),
);

/** One authorized Xero organisation, as returned by GET /connections. */
export type XeroConnectionInfo = z.infer<typeof connectionsSchema>[number];

function basicAuthHeader(config: XeroConfig): string {
  const raw = `${config.clientId}:${config.clientSecret}`;
  return `Basic ${Buffer.from(raw, "utf8").toString("base64")}`;
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Nothing useful to do; the body is not needed.
  }
}

function resolveFetch(deps: XeroDeps): typeof fetch {
  return deps.fetchImpl ?? globalThis.fetch;
}

function timeout(deps: XeroDeps): AbortSignal {
  return AbortSignal.timeout(deps.timeoutMs ?? XERO_DEFAULT_TIMEOUT_MS);
}

async function postForm(
  params: Record<string, string>,
  config: XeroConfig,
  deps: XeroDeps,
): Promise<XeroTokenResult> {
  const endpoints = deps.endpoints ?? XERO_DEFAULT_ENDPOINTS;
  const now = (deps.now ?? (() => new Date()))();

  let response: Response;
  try {
    response = await resolveFetch(deps)(endpoints.tokenUrl, {
      method: "POST",
      headers: {
        Authorization: basicAuthHeader(config),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams(params).toString(),
      signal: timeout(deps),
      // Never follow a redirect with credentials attached.
      redirect: "error",
    });
  } catch {
    throw new XeroTransientError("network");
  }

  if (response.status === 400 || response.status === 401) {
    await discardBody(response);
    return { kind: "rejected" };
  }
  if (response.status === 429) {
    await discardBody(response);
    throw new XeroTransientError("rate_limited");
  }
  if (response.status >= 500) {
    await discardBody(response);
    throw new XeroTransientError("server_error");
  }
  if (!response.ok) {
    await discardBody(response);
    throw new XeroTransientError("unexpected_status");
  }

  let json: unknown;
  try {
    json = await response.json();
  } catch {
    throw new XeroTransientError("bad_response");
  }
  const parsed = tokenResponseSchema.safeParse(json);
  if (!parsed.success) throw new XeroTransientError("bad_response");

  return {
    kind: "ok",
    tokens: {
      accessToken: parsed.data.access_token,
      refreshToken: parsed.data.refresh_token,
      accessTokenExpiresAt: new Date(
        now.getTime() + Math.floor(parsed.data.expires_in * 1000),
      ),
      refreshTokenExpiresAt: new Date(
        now.getTime() + XERO_REFRESH_TOKEN_LIFETIME_MS,
      ),
    },
  };
}

/** Exchanges a one-time authorization code for tokens. */
export function exchangeXeroAuthorizationCode(
  code: string,
  config: XeroConfig,
  deps: XeroDeps = {},
): Promise<XeroTokenResult> {
  return postForm(
    {
      grant_type: "authorization_code",
      code,
      redirect_uri: config.redirectUri,
    },
    config,
    deps,
  );
}

/** Trades a refresh token for a new pair (Xero rotates the refresh token). */
export function refreshXeroTokens(
  refreshToken: string,
  config: XeroConfig,
  deps: XeroDeps = {},
): Promise<XeroTokenResult> {
  return postForm(
    { grant_type: "refresh_token", refresh_token: refreshToken },
    config,
    deps,
  );
}

/**
 * Reads the `authentication_event_id` claim from a Xero access token (a JWT)
 * WITHOUT verifying it. That is safe here: the token was just received from
 * Xero over TLS, and the value is only used to narrow GET /connections to the
 * organisations chosen in THIS consent. Returns undefined when absent or not
 * in the expected shape.
 */
export function readAuthEventId(accessToken: string): string | undefined {
  const parts = accessToken.split(".");
  const payload = parts[1];
  if (parts.length !== 3 || !payload) return undefined;
  try {
    const claims: unknown = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    );
    if (typeof claims !== "object" || claims === null) return undefined;
    const value = (claims as Record<string, unknown>).authentication_event_id;
    return typeof value === "string" && IDENTIFIER.test(value)
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * GET /connections. With `authEventId`, Xero returns only the organisations
 * authorized in that consent. Throws XeroTransientError for any failure.
 */
export async function fetchXeroConnections(
  accessToken: string,
  authEventId: string | undefined,
  deps: XeroDeps = {},
): Promise<XeroConnectionInfo[]> {
  const endpoints = deps.endpoints ?? XERO_DEFAULT_ENDPOINTS;
  const url = new URL(endpoints.connectionsUrl);
  if (authEventId) url.searchParams.set("authEventId", authEventId);

  let response: Response;
  try {
    response = await resolveFetch(deps)(url.toString(), {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
      signal: timeout(deps),
      redirect: "error",
    });
  } catch {
    throw new XeroTransientError("network");
  }

  if (response.status === 429) {
    await discardBody(response);
    throw new XeroTransientError("rate_limited");
  }
  if (response.status >= 500) {
    await discardBody(response);
    throw new XeroTransientError("server_error");
  }
  if (!response.ok) {
    await discardBody(response);
    throw new XeroTransientError("unexpected_status");
  }

  let json: unknown;
  try {
    json = await response.json();
  } catch {
    throw new XeroTransientError("bad_response");
  }
  const parsed = connectionsSchema.safeParse(json);
  if (!parsed.success) throw new XeroTransientError("bad_response");
  return parsed.data;
}

/**
 * V1 tenant choice: among ORGANISATION connections (never PRACTICE), the
 * OLDEST by createdDateUtc, ties broken by tenantId — deterministic whatever
 * order Xero returns them in. Null when there is none.
 *
 * When `preferredTenantId` (the organisation already stored for this company)
 * is among the ORGANISATION connections it wins over the oldest-first rule, so
 * a re-consent never silently switches an already-linked organisation.
 */
export function pickXeroTenant(
  connections: XeroConnectionInfo[],
  preferredTenantId?: string | null,
): XeroConnectionInfo | null {
  const organisations = connections
    .filter((connection) => connection.tenantType === "ORGANISATION")
    .sort(
      (a, b) =>
        (a.createdDateUtc ?? "").localeCompare(b.createdDateUtc ?? "") ||
        a.tenantId.localeCompare(b.tenantId),
    );
  const preferred = preferredTenantId
    ? organisations.find((c) => c.tenantId === preferredTenantId)
    : undefined;
  return preferred ?? organisations[0] ?? null;
}

/**
 * Best-effort DELETE /connections/{id}: removes Aera's access to that
 * organisation at Xero. Never throws; returns whether Xero confirmed.
 */
export async function deleteXeroConnection(
  accessToken: string,
  connectionId: string,
  deps: XeroDeps = {},
): Promise<boolean> {
  if (!IDENTIFIER.test(connectionId)) return false;
  const endpoints = deps.endpoints ?? XERO_DEFAULT_ENDPOINTS;
  try {
    const response = await resolveFetch(deps)(
      `${endpoints.connectionsUrl}/${connectionId}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: timeout(deps),
        redirect: "error",
      },
    );
    await discardBody(response);
    return response.ok;
  } catch {
    return false;
  }
}
