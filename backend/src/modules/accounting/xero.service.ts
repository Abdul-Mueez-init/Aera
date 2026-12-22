/**
 * Task 1.11a — Xero connection lifecycle (backend only; no sync client yet).
 *
 *   buildXeroAuthorizeUrl    owner starts the connect flow
 *   completeXeroConnection   Xero callback: verify, exchange, find tenant,
 *                            store encrypted
 *   disconnectXero           wipe tokens, best-effort removal at Xero, keep
 *                            mappings
 *   getValidXeroAccessToken  what the 1.11b client calls before each API call
 *
 * Mirrors qbo.service.ts; the invariants are the same:
 *   - Tokens exist only as token-cipher envelopes bound (AAD) to
 *     `${companyId}:XERO`; plaintext lives in local variables only.
 *   - Tenant comes from the authenticated token or from the verified state,
 *     never from request input; every query filters by companyId.
 *   - A connection is marked ERROR only on a DEFINITIVE failure (Xero 400/401
 *     on refresh, or stored tokens that cannot be decrypted). Network errors,
 *     429 and 5xx throw XeroTransientError and leave the status CONNECTED.
 *   - Refresh is single-flight per connection inside this process, and every
 *     write after a refresh is a compare-and-swap on the token ciphertext we
 *     read. Xero rotates the refresh token on every use, so losing that race
 *     must never overwrite the winner's pair.
 *
 * Where the Xero connection id lives: NOWHERE. `DELETE /connections/{id}`
 * needs Xero's connection id, but the schema has no column for it and 1.11a
 * adds no migration. Disconnect therefore looks the id up from the stored
 * tenant id (see disconnectXero). The connections LIST is the generic
 * `listAccountingConnections` from qbo.service.ts (provider-agnostic).
 */
import type { AccountingConnection } from "../../generated/prisma/index.js";
import {
  isCompanyCancelled,
  isCompanyCancelledForWrite,
} from "../../common/company-state.js";
import { AppError } from "../../common/errors.js";
import { logger } from "../../common/logger.js";
import {
  TokenCipherError,
  decryptToken,
  encryptToken,
} from "../../common/crypto/token-cipher.js";
import { prisma } from "../../db/prisma.js";
import {
  AccountingConnectionNotConnectedError,
  AccountingConnectionNotFoundError,
} from "./accounting-sync.errors.js";
import { AccountingNotConfiguredError } from "./qbo.config.js";
import {
  AccountingReconnectRequiredError,
  AccountingTokenRefreshConflictError,
  SAFE_CONNECTION_SELECT,
  rethrowUnlessUndecryptable,
} from "./qbo.service.js";
import { signOAuthState, verifyOAuthState } from "./qbo.state.js";
import {
  XERO_DEFAULT_ENDPOINTS,
  XERO_PROVIDER,
  XERO_PROVIDER_LABEL,
  XERO_SCOPE,
  loadXeroConfig,
  type XeroConfig,
} from "./xero.config.js";
import {
  XeroTransientError,
  deleteXeroConnection,
  exchangeXeroAuthorizationCode,
  fetchXeroConnections,
  pickXeroTenant,
  readAuthEventId,
  refreshXeroTokens,
  type XeroDeps,
  type XeroTokenResult,
  type XeroTokenSet,
} from "./xero.oauth.js";

/** Refresh when the access token has less than this left. */
const REFRESH_SKEW_MS = 5 * 60 * 1000;
/** Re-read rounds after losing a compare-and-swap before giving up. */
const MAX_RESOLVE_ATTEMPTS = 3;
const RECONNECT_MESSAGE =
  "Xero rejected the saved connection. Reconnect Xero to continue.";

/** AAD for token encryption. Derived only from immutable identifiers. */
export function xeroTokenContext(companyId: string): string {
  return `${companyId}:${XERO_PROVIDER}`;
}

function now(deps: XeroDeps): Date {
  return (deps.now ?? (() => new Date()))();
}

function reconnectRequired(): AccountingReconnectRequiredError {
  return new AccountingReconnectRequiredError(XERO_PROVIDER_LABEL);
}

// ---------------------------------------------------------------------------
// Connect
// ---------------------------------------------------------------------------

/** Builds the Xero authorize URL carrying a signed, expiring state. */
export function buildXeroAuthorizeUrl(
  subject: { companyId: string; userId: string },
  deps: XeroDeps = {},
): string {
  const config = deps.config ?? loadXeroConfig();
  const endpoints = deps.endpoints ?? XERO_DEFAULT_ENDPOINTS;
  const url = new URL(endpoints.authorizeUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("scope", XERO_SCOPE);
  url.searchParams.set(
    "state",
    signOAuthState(XERO_PROVIDER, subject, now(deps)),
  );
  // Xero documents %20 between scopes; URLSearchParams would write "+".
  // A literal "+" in a value is already encoded as %2B, so this is safe.
  url.search = url.searchParams.toString().replace(/\+/g, "%20");
  return url.toString();
}

export type XeroCallbackFailure =
  | "STATE_INVALID"
  | "NOT_OWNER"
  | "COMPANY_CANCELLED"
  | "CODE_REJECTED"
  | "PROVIDER_UNAVAILABLE"
  | "NOT_CONFIGURED"
  | "NO_ORGANISATION";

export type XeroCallbackOutcome =
  { ok: true } | { ok: false; reason: XeroCallbackFailure };

/**
 * Finds the Xero organisation to connect, or null when there is none.
 *
 * First narrows GET /connections to this consent (`authEventId`) so an
 * organisation from an EARLIER consent is not picked by mistake. But when the
 * user re-consents to an organisation Aera/Xero already links, Xero reuses that
 * existing connection, which keeps its ORIGINAL authEventId; the narrowed list
 * is then empty although the organisation is connected. Only in that case
 * (no ORGANISATION in the narrowed list) we fall back to the unfiltered list
 * and apply the same selection rule, except that `preferredTenantId` (the
 * organisation already stored for this company) wins when it is among them.
 * The narrowed-list path is unchanged. Throws XeroTransientError if a call
 * fails.
 */
async function findXeroTenantId(
  accessToken: string,
  preferredTenantId: string | null,
  deps: XeroDeps,
): Promise<string | null> {
  const authEventId = readAuthEventId(accessToken);
  const narrowed = pickXeroTenant(
    await fetchXeroConnections(accessToken, authEventId, deps),
  );
  // Without an authEventId the first call already was the unfiltered list.
  if (narrowed || !authEventId) return narrowed?.tenantId ?? null;
  const all = await fetchXeroConnections(accessToken, undefined, deps);
  return pickXeroTenant(all, preferredTenantId)?.tenantId ?? null;
}

/**
 * Handles the Xero redirect. Expected failures are returned, not thrown, so
 * the route can render a static page for each; unexpected errors propagate.
 *
 * Order matters: authenticity first (state), then authority (the state's user
 * must STILL be an active OWNER of that company), then configuration, and only
 * then the single-use code is spent. After the exchange, the organisation
 * (tenant) is looked up; nothing is stored unless that succeeds.
 *
 * Tenant choice (V1): see `findXeroTenantId` — GET /connections narrowed to
 * this consent's `authEventId`, falling back to the unfiltered list when the
 * narrowed list has no ORGANISATION (re-consent to an already-linked
 * organisation). The oldest ORGANISATION connection wins (`pickXeroTenant`).
 * Any other organisation stays connected at Xero but is unused by Aera.
 */
export async function completeXeroConnection(
  input: { code: string; state: string },
  deps: XeroDeps = {},
): Promise<XeroCallbackOutcome> {
  const subject = verifyOAuthState(XERO_PROVIDER, input.state, now(deps));
  if (!subject) return { ok: false, reason: "STATE_INVALID" };

  const owner = await prisma.companyMember.findFirst({
    where: {
      companyId: subject.companyId,
      userId: subject.userId,
      role: "OWNER",
      status: "ACTIVE",
      user: { isActive: true },
    },
    select: { id: true },
  });
  if (!owner) return { ok: false, reason: "NOT_OWNER" };
  // Before the single-use code is spent.
  if (await isCompanyCancelled(subject.companyId)) {
    return { ok: false, reason: "COMPANY_CANCELLED" };
  }

  const context = xeroTokenContext(subject.companyId);
  let config: XeroConfig;
  try {
    config = deps.config ?? loadXeroConfig();
    // Fail before the one-time code is consumed if encryption cannot work.
    encryptToken("preflight", context);
  } catch (error) {
    if (error instanceof AccountingNotConfiguredError) {
      return { ok: false, reason: "NOT_CONFIGURED" };
    }
    if (
      error instanceof TokenCipherError &&
      (error.code === "KEY_MISSING" || error.code === "KEY_INVALID")
    ) {
      return { ok: false, reason: "NOT_CONFIGURED" };
    }
    throw error;
  }

  // The organisation already linked to this company, if any: preferred when
  // the unfiltered fallback list is needed (see findXeroTenantId). Read before
  // the one-time code is spent, so a database failure cannot burn the code.
  const stored = await prisma.accountingConnection.findUnique({
    where: {
      companyId_provider: {
        companyId: subject.companyId,
        provider: XERO_PROVIDER,
      },
    },
    select: { externalCompanyId: true },
  });

  let result: XeroTokenResult;
  let tenantId: string | null;
  try {
    result = await exchangeXeroAuthorizationCode(input.code, config, deps);
    if (result.kind === "rejected") {
      return { ok: false, reason: "CODE_REJECTED" };
    }
    tenantId = await findXeroTenantId(
      result.tokens.accessToken,
      stored?.externalCompanyId ?? null,
      deps,
    );
  } catch (error) {
    if (error instanceof XeroTransientError) {
      return { ok: false, reason: "PROVIDER_UNAVAILABLE" };
    }
    throw error;
  }
  if (!tenantId) return { ok: false, reason: "NO_ORGANISATION" };

  const tokens = result.tokens;
  const accessTokenEncrypted = encryptToken(tokens.accessToken, context);
  const refreshTokenEncrypted = encryptToken(tokens.refreshToken, context);

  const tenantChanged = await prisma.$transaction(async (tx) => {
    // Rechecked here: the company may have been cancelled during the exchange.
    // Nothing is written, so an existing connection stays exactly as it was.
    if (await isCompanyCancelledForWrite(tx, subject.companyId)) return null;

    const existing = await tx.accountingConnection.findUnique({
      where: {
        companyId_provider: {
          companyId: subject.companyId,
          provider: XERO_PROVIDER,
        },
      },
      select: { id: true, externalCompanyId: true },
    });

    // A different Xero organisation: every stored Aera<->Xero link points at
    // records that do not exist there, so they go. Same tenant: keep them.
    const changed =
      existing !== null && existing.externalCompanyId !== tenantId;
    if (existing && changed) {
      await tx.accountingExternalMapping.deleteMany({
        where: { companyId: subject.companyId, connectionId: existing.id },
      });
    }

    const data = {
      status: "CONNECTED" as const,
      externalCompanyId: tenantId,
      accessTokenEncrypted,
      refreshTokenEncrypted,
      accessTokenExpiresAt: tokens.accessTokenExpiresAt,
      refreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
      scopes: XERO_SCOPE,
      connectedById: subject.userId,
      lastError: null,
      ...(changed ? { lastSyncAt: null } : {}),
    };
    await tx.accountingConnection.upsert({
      where: {
        companyId_provider: {
          companyId: subject.companyId,
          provider: XERO_PROVIDER,
        },
      },
      create: {
        companyId: subject.companyId,
        provider: XERO_PROVIDER,
        ...data,
      },
      update: data,
    });
    return changed;
  });

  if (tenantChanged === null) return { ok: false, reason: "COMPANY_CANCELLED" };

  logger.info(
    { companyId: subject.companyId, provider: XERO_PROVIDER, tenantChanged },
    "Xero connected",
  );
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Disconnect
// ---------------------------------------------------------------------------

/**
 * Removes Aera's authorization for `tenantId` at Xero. Needs a live access
 * token, so it spends the (already-doomed) refresh token on a refresh, lists
 * connections, and DELETEs the one whose tenantId matches. Never throws.
 * Returns true when Xero confirms, or when the organisation is already gone.
 */
async function removeAtXero(
  refreshToken: string,
  tenantId: string,
  deps: XeroDeps,
): Promise<boolean> {
  try {
    const config = deps.config ?? loadXeroConfig();
    const refreshed = await refreshXeroTokens(refreshToken, config, deps);
    if (refreshed.kind !== "ok") return false; // already dead at Xero
    const connections = await fetchXeroConnections(
      refreshed.tokens.accessToken,
      undefined,
      deps,
    );
    const match = connections.find((c) => c.tenantId === tenantId);
    if (!match) return true;
    return await deleteXeroConnection(
      refreshed.tokens.accessToken,
      match.id,
      deps,
    );
  } catch {
    return false; // Not configured / Xero unreachable: the local wipe stands.
  }
}

/**
 * Wipes the tokens FIRST (so a failed removal can never leave live
 * credentials behind), then removes the connection at Xero on a best-effort
 * basis. Mappings and the tenant ID are kept so reconnecting the same Xero
 * organisation resumes without duplicates. Works even when XERO_* is not
 * configured (the removal is then skipped).
 */
export async function disconnectXero(companyId: string, deps: XeroDeps = {}) {
  const connection = await prisma.accountingConnection.findUnique({
    where: { companyId_provider: { companyId, provider: XERO_PROVIDER } },
  });
  if (!connection) {
    throw new AppError(
      "ACCOUNTING_CONNECTION_NOT_FOUND",
      "No Xero connection exists for this company",
      404,
    );
  }

  let refreshToken: string | null = null;
  if (connection.refreshTokenEncrypted) {
    try {
      refreshToken = decryptToken(
        connection.refreshTokenEncrypted,
        xeroTokenContext(companyId),
      );
    } catch {
      refreshToken = null; // Undecryptable or no key: nothing to revoke.
    }
  }

  await prisma.accountingConnection.updateMany({
    where: { id: connection.id, companyId },
    data: {
      status: "DISCONNECTED",
      accessTokenEncrypted: null,
      refreshTokenEncrypted: null,
      accessTokenExpiresAt: null,
      refreshTokenExpiresAt: null,
      scopes: null,
      lastError: null,
    },
  });

  let removed = false;
  if (refreshToken && connection.externalCompanyId) {
    removed = await removeAtXero(
      refreshToken,
      connection.externalCompanyId,
      deps,
    );
  }
  logger.info(
    { companyId, provider: XERO_PROVIDER, removedAtXero: removed },
    "Xero disconnected",
  );

  return prisma.accountingConnection.findFirstOrThrow({
    where: { id: connection.id, companyId },
    select: SAFE_CONNECTION_SELECT,
  });
}

// ---------------------------------------------------------------------------
// Access token for the 1.11b client
// ---------------------------------------------------------------------------

/** What the Xero API client needs per call: bearer token + `xero-tenant-id`. */
export interface XeroAccessGrant {
  accessToken: string;
  tenantId: string;
}

type Step = { kind: "grant"; grant: XeroAccessGrant } | { kind: "reload" };

const inFlight = new Map<string, Promise<XeroAccessGrant>>();

/**
 * Returns a plaintext access token (valid for at least a few minutes) plus the
 * connection's tenant id, refreshing and persisting rotated tokens when
 * needed.
 *
 * Throws:
 *   AccountingConnectionNotConnectedError  status is not CONNECTED
 *   AccountingReconnectRequiredError       definitive rejection or unusable
 *                                          stored state; status -> ERROR
 *   XeroTransientError                     network/429/5xx; status unchanged
 *   AccountingNotConfiguredError           XERO_* or the encryption key missing
 *   AccountingTokenRefreshConflictError    lost the race repeatedly
 *
 * Concurrent callers for one connection share a single refresh.
 */
export function getValidXeroAccessToken(
  connection: AccountingConnection,
  deps: XeroDeps = {},
): Promise<XeroAccessGrant> {
  const running = inFlight.get(connection.id);
  if (running) return running;

  const promise: Promise<XeroAccessGrant> = resolveAccessToken(
    connection,
    deps,
  ).finally(() => {
    if (inFlight.get(connection.id) === promise) {
      inFlight.delete(connection.id);
    }
  });
  inFlight.set(connection.id, promise);
  return promise;
}

function isFresh(connection: AccountingConnection, at: Date): boolean {
  return (
    connection.accessTokenEncrypted !== null &&
    connection.accessTokenExpiresAt !== null &&
    connection.accessTokenExpiresAt.getTime() > at.getTime() + REFRESH_SKEW_MS
  );
}

async function resolveAccessToken(
  start: AccountingConnection,
  deps: XeroDeps,
): Promise<XeroAccessGrant> {
  if (start.provider !== XERO_PROVIDER) {
    throw new Error("getValidXeroAccessToken requires a Xero connection");
  }

  let current = start;
  for (let attempt = 0; attempt < MAX_RESOLVE_ATTEMPTS; attempt += 1) {
    if (current.status !== "CONNECTED") {
      throw new AccountingConnectionNotConnectedError(
        current.id,
        current.status,
      );
    }

    // A CONNECTED Xero row always has a tenant; without one it is unusable.
    const step = !current.externalCompanyId
      ? await failDefinitively(current)
      : isFresh(current, now(deps))
        ? await useStoredAccessToken(current, current.externalCompanyId)
        : await refreshOnce(current, current.externalCompanyId, deps);
    if (step.kind === "grant") return step.grant;

    // The row changed under us (another refresh, disconnect or reconnect).
    // Re-read it and decide again from what is actually stored.
    const reloaded = await prisma.accountingConnection.findFirst({
      where: { id: current.id, companyId: current.companyId },
    });
    if (!reloaded) throw new AccountingConnectionNotFoundError(current.id);
    current = reloaded;
  }
  throw new AccountingTokenRefreshConflictError(XERO_PROVIDER_LABEL);
}

async function useStoredAccessToken(
  connection: AccountingConnection,
  tenantId: string,
): Promise<Step> {
  try {
    return {
      kind: "grant",
      grant: {
        accessToken: decryptToken(
          connection.accessTokenEncrypted as string,
          xeroTokenContext(connection.companyId),
        ),
        tenantId,
      },
    };
  } catch (error) {
    rethrowUnlessUndecryptable(error, XERO_PROVIDER_LABEL);
    return failDefinitively(connection);
  }
}

async function refreshOnce(
  connection: AccountingConnection,
  tenantId: string,
  deps: XeroDeps,
): Promise<Step> {
  const config = deps.config ?? loadXeroConfig();
  const context = xeroTokenContext(connection.companyId);

  if (!connection.refreshTokenEncrypted) return failDefinitively(connection);

  let refreshToken: string;
  try {
    refreshToken = decryptToken(connection.refreshTokenEncrypted, context);
  } catch (error) {
    rethrowUnlessUndecryptable(error, XERO_PROVIDER_LABEL);
    return failDefinitively(connection);
  }

  // Throws XeroTransientError for network/429/5xx: status stays CONNECTED.
  const result = await refreshXeroTokens(refreshToken, config, deps);
  if (result.kind === "rejected") return failDefinitively(connection);

  return persistRotatedTokens(connection, tenantId, result.tokens, context);
}

async function persistRotatedTokens(
  connection: AccountingConnection,
  tenantId: string,
  tokens: XeroTokenSet,
  context: string,
): Promise<Step> {
  // Compare-and-swap: only write if the refresh token we spent is still the
  // stored one and the connection is still CONNECTED.
  const swapped = await prisma.accountingConnection.updateMany({
    where: {
      id: connection.id,
      companyId: connection.companyId,
      status: "CONNECTED",
      refreshTokenEncrypted: connection.refreshTokenEncrypted,
    },
    data: {
      accessTokenEncrypted: encryptToken(tokens.accessToken, context),
      refreshTokenEncrypted: encryptToken(tokens.refreshToken, context),
      accessTokenExpiresAt: tokens.accessTokenExpiresAt,
      refreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
      lastError: null,
    },
  });
  return swapped.count === 1
    ? { kind: "grant", grant: { accessToken: tokens.accessToken, tenantId } }
    : { kind: "reload" };
}

/**
 * Marks the connection ERROR — but only if it is still exactly what we read.
 * If another process refreshed it meanwhile, our "rejection" was just us
 * presenting a refresh token that process had already rotated, so we reload
 * instead of killing a healthy connection.
 */
async function failDefinitively(
  connection: AccountingConnection,
): Promise<Step> {
  const marked = await prisma.accountingConnection.updateMany({
    where: {
      id: connection.id,
      companyId: connection.companyId,
      status: "CONNECTED",
      refreshTokenEncrypted: connection.refreshTokenEncrypted,
      accessTokenEncrypted: connection.accessTokenEncrypted,
    },
    data: { status: "ERROR", lastError: RECONNECT_MESSAGE },
  });
  if (marked.count === 0) return { kind: "reload" };

  logger.warn(
    { connectionId: connection.id, companyId: connection.companyId },
    "Xero connection marked ERROR; reconnect required",
  );
  throw reconnectRequired();
}
