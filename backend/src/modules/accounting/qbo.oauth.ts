/**
 * Task 1.10a2 — HTTP calls to Intuit's OAuth endpoints (token exchange, token
 * refresh, revoke). Uses the global `fetch` only.
 *
 * Outcome model, so callers can apply the approved failure policy:
 *   - `{ kind: "ok" }`        the endpoint issued tokens.
 *   - `{ kind: "rejected" }`  DEFINITIVE rejection: HTTP 400 or 401.
 *   - throws QboTransientError  anything else (network error, timeout, 429,
 *     5xx, any other status, an unreadable body) — the situation may clear on
 *     its own, so callers must not treat it as "the connection is dead".
 *
 * Secrecy: request bodies, response bodies, tokens, the client secret and the
 * Basic header never reach a log line or an error message here. The only
 * context kept on an error is a fixed `reason` code.
 */
import { z } from "zod";
import { AppError } from "../../common/errors.js";
import type { QboConfig, QboEndpoints } from "./qbo.config.js";
import { QBO_DEFAULT_ENDPOINTS } from "./qbo.config.js";

/** Injection points for tests; every field is optional. */
export interface QboDeps {
  /** Defaults to the global `fetch`, resolved at call time. */
  fetchImpl?: typeof fetch;
  endpoints?: QboEndpoints;
  now?: () => Date;
  /** Skips reading QBO_* from process.env. */
  config?: QboConfig;
  timeoutMs?: number;
}

export const QBO_DEFAULT_TIMEOUT_MS = 10_000;

export type QboTransientReason =
  | "network"
  | "rate_limited"
  | "server_error"
  | "unexpected_status"
  | "bad_response";

/** QuickBooks could not be reached or answered unusably; retrying may work. */
export class QboTransientError extends AppError {
  constructor(public readonly reason: QboTransientReason) {
    super(
      "ACCOUNTING_PROVIDER_UNAVAILABLE",
      "QuickBooks is temporarily unavailable. Try again shortly.",
      502,
    );
    this.name = "QboTransientError";
  }
}

export interface QboTokenSet {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: Date;
  /** Null when Intuit did not state a refresh-token lifetime. */
  refreshTokenExpiresAt: Date | null;
}

export type QboTokenResult =
  | { kind: "ok"; tokens: QboTokenSet }
  | { kind: "rejected" };

const tokenResponseSchema = z.object({
  access_token: z.string().min(1).max(8192),
  refresh_token: z.string().min(1).max(8192),
  expires_in: z.number().positive().finite(),
  x_refresh_token_expires_in: z.number().positive().finite().optional(),
});

function basicAuthHeader(config: QboConfig): string {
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

async function postForm(
  params: Record<string, string>,
  config: QboConfig,
  deps: QboDeps,
): Promise<QboTokenResult> {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const endpoints = deps.endpoints ?? QBO_DEFAULT_ENDPOINTS;
  const now = (deps.now ?? (() => new Date()))();

  let response: Response;
  try {
    response = await fetchImpl(endpoints.tokenUrl, {
      method: "POST",
      headers: {
        Authorization: basicAuthHeader(config),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(deps.timeoutMs ?? QBO_DEFAULT_TIMEOUT_MS),
      // Never follow a redirect with credentials attached.
      redirect: "error",
    });
  } catch {
    throw new QboTransientError("network");
  }

  if (response.status === 400 || response.status === 401) {
    await discardBody(response);
    return { kind: "rejected" };
  }
  if (response.status === 429) {
    await discardBody(response);
    throw new QboTransientError("rate_limited");
  }
  if (response.status >= 500) {
    await discardBody(response);
    throw new QboTransientError("server_error");
  }
  if (!response.ok) {
    await discardBody(response);
    throw new QboTransientError("unexpected_status");
  }

  let json: unknown;
  try {
    json = await response.json();
  } catch {
    throw new QboTransientError("bad_response");
  }
  const parsed = tokenResponseSchema.safeParse(json);
  if (!parsed.success) {
    throw new QboTransientError("bad_response");
  }

  const refreshLifetime = parsed.data.x_refresh_token_expires_in;
  return {
    kind: "ok",
    tokens: {
      accessToken: parsed.data.access_token,
      refreshToken: parsed.data.refresh_token,
      accessTokenExpiresAt: new Date(
        now.getTime() + Math.floor(parsed.data.expires_in * 1000),
      ),
      refreshTokenExpiresAt:
        refreshLifetime === undefined
          ? null
          : new Date(now.getTime() + Math.floor(refreshLifetime * 1000)),
    },
  };
}

/** Exchanges a one-time authorization code for tokens. */
export function exchangeQboAuthorizationCode(
  code: string,
  config: QboConfig,
  deps: QboDeps = {},
): Promise<QboTokenResult> {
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

/** Trades a refresh token for a new token pair (Intuit rotates the refresh token). */
export function refreshQboTokens(
  refreshToken: string,
  config: QboConfig,
  deps: QboDeps = {},
): Promise<QboTokenResult> {
  return postForm(
    { grant_type: "refresh_token", refresh_token: refreshToken },
    config,
    deps,
  );
}

/**
 * Best-effort revoke. Never throws: disconnecting must succeed locally even
 * when Intuit is unreachable. Returns whether Intuit confirmed the revoke.
 */
export async function revokeQboToken(
  token: string,
  config: QboConfig,
  deps: QboDeps = {},
): Promise<boolean> {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const endpoints = deps.endpoints ?? QBO_DEFAULT_ENDPOINTS;
  try {
    const response = await fetchImpl(endpoints.revokeUrl, {
      method: "POST",
      headers: {
        Authorization: basicAuthHeader(config),
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(deps.timeoutMs ?? QBO_DEFAULT_TIMEOUT_MS),
      redirect: "error",
    });
    await discardBody(response);
    return response.ok;
  } catch {
    return false;
  }
}
