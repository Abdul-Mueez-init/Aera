/**
 * Task 1.10a2 — QuickBooks Online connection lifecycle (backend only).
 *
 *   buildQboAuthorizeUrl     owner starts the connect flow
 *   completeQboConnection    Intuit callback: verify, exchange, store encrypted
 *   disconnectQbo            revoke (best effort), wipe tokens, keep mappings
 *   listAccountingConnections  safe fields only — never token columns
 *   getValidQboAccessToken   what the 1.10b client calls before each API call
 *
 * Invariants:
 *   - Tokens exist only as token-cipher envelopes bound (AAD) to
 *     `${companyId}:QUICKBOOKS_ONLINE`; plaintext lives in local variables only.
 *   - Tenant comes from the authenticated token or from the verified state,
 *     never from request input; every query filters by companyId.
 *   - A connection is marked ERROR only on a DEFINITIVE failure (Intuit
 *     400/401, or stored tokens that cannot be decrypted). Network errors,
 *     429 and 5xx throw QboTransientError and leave the status CONNECTED.
 *   - Refresh is single-flight per connection inside this process, and every
 *     write that follows a refresh is a compare-and-swap on the token
 *     ciphertext we read, so a concurrent refresh, disconnect or reconnect is
 *     never overwritten or resurrected.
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
import {
  AccountingNotConfiguredError,
  QBO_DEFAULT_ENDPOINTS,
  QBO_PROVIDER,
  QBO_SCOPE,
  loadQboConfig,
  type QboConfig,
} from "./qbo.config.js";
import {
  exchangeQboAuthorizationCode,
  QboTransientError,
  refreshQboTokens,
  revokeQboToken,
  type QboDeps,
  type QboTokenResult,
  type QboTokenSet,
} from "./qbo.oauth.js";
import { signQboState, verifyQboState } from "./qbo.state.js";

/** Refresh when the access token has less than this left. */
const REFRESH_SKEW_MS = 5 * 60 * 1000;
/** Re-read rounds after losing a compare-and-swap before giving up. */
const MAX_RESOLVE_ATTEMPTS = 3;
const RECONNECT_MESSAGE =
  "QuickBooks rejected the saved connection. Reconnect QuickBooks to continue.";

/** The stored tokens are dead; the owner must run the connect flow again. */
export class AccountingReconnectRequiredError extends AppError {
  constructor(providerLabel = "QuickBooks") {
    super(
      "ACCOUNTING_RECONNECT_REQUIRED",
      `${providerLabel} must be reconnected before it can sync`,
      409,
    );
    this.name = "AccountingReconnectRequiredError";
  }
}

/** Another refresh/disconnect kept changing the connection under us. */
export class AccountingTokenRefreshConflictError extends AppError {
  constructor(providerLabel = "QuickBooks") {
    super(
      "ACCOUNTING_TOKEN_REFRESH_CONFLICT",
      `The ${providerLabel} connection changed while refreshing; try again`,
      409,
    );
    this.name = "AccountingTokenRefreshConflictError";
  }
}

/** AAD for token encryption. Derived only from immutable identifiers. */
export function qboTokenContext(companyId: string): string {
  return `${companyId}:${QBO_PROVIDER}`;
}

function now(deps: QboDeps): Date {
  return (deps.now ?? (() => new Date()))();
}

/**
 * Called from a catch block around a decrypt. Returns normally ONLY when the
 * stored envelope itself is unusable (malformed or failed authentication) —
 * the "undecryptable tokens" case, which is a definitive failure. Key problems
 * are operator configuration errors (503), never a verdict on the stored
 * token, and anything unexpected is rethrown untouched.
 */
export function rethrowUnlessUndecryptable(
  error: unknown,
  providerLabel = "QuickBooks",
): void {
  if (!(error instanceof TokenCipherError)) throw error;
  if (error.code === "KEY_MISSING" || error.code === "KEY_INVALID") {
    throw new AccountingNotConfiguredError(providerLabel);
  }
  if (error.code === "FORMAT_INVALID" || error.code === "DECRYPT_FAILED") {
    return;
  }
  throw error;
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

// Explicit allow-list: the token columns are never even read.
export const SAFE_CONNECTION_SELECT = {
  id: true,
  provider: true,
  status: true,
  externalCompanyId: true,
  scopes: true,
  connectedById: true,
  refreshTokenExpiresAt: true,
  lastSyncAt: true,
  lastError: true,
  createdAt: true,
  updatedAt: true,
} as const;

export function listAccountingConnections(companyId: string) {
  return prisma.accountingConnection.findMany({
    where: { companyId },
    select: SAFE_CONNECTION_SELECT,
    orderBy: { createdAt: "asc" },
  });
}

// ---------------------------------------------------------------------------
// Connect
// ---------------------------------------------------------------------------

/** Builds the Intuit authorize URL carrying a signed, expiring state. */
export function buildQboAuthorizeUrl(
  subject: { companyId: string; userId: string },
  deps: QboDeps = {},
): string {
  const config = deps.config ?? loadQboConfig();
  const endpoints = deps.endpoints ?? QBO_DEFAULT_ENDPOINTS;
  const url = new URL(endpoints.authorizeUrl);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("scope", QBO_SCOPE);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", signQboState(subject, now(deps)));
  return url.toString();
}

export type QboCallbackFailure =
  | "STATE_INVALID"
  | "NOT_OWNER"
  | "COMPANY_CANCELLED"
  | "CODE_REJECTED"
  | "PROVIDER_UNAVAILABLE"
  | "NOT_CONFIGURED";

export type QboCallbackOutcome =
  { ok: true } | { ok: false; reason: QboCallbackFailure };

/**
 * Handles the Intuit redirect. Expected failures are returned, not thrown, so
 * the route can render a static page for each; unexpected errors propagate.
 *
 * Order matters: authenticity first (state), then authority (the state's user
 * must STILL be an active OWNER of that company), then configuration, and only
 * then the single-use code is spent.
 */
export async function completeQboConnection(
  input: { code: string; realmId: string; state: string },
  deps: QboDeps = {},
): Promise<QboCallbackOutcome> {
  const subject = verifyQboState(input.state, now(deps));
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

  const context = qboTokenContext(subject.companyId);
  let config: QboConfig;
  try {
    config = deps.config ?? loadQboConfig();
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

  let result: QboTokenResult;
  try {
    result = await exchangeQboAuthorizationCode(input.code, config, deps);
  } catch (error) {
    if (error instanceof QboTransientError) {
      return { ok: false, reason: "PROVIDER_UNAVAILABLE" };
    }
    throw error;
  }
  if (result.kind === "rejected") return { ok: false, reason: "CODE_REJECTED" };

  const tokens = result.tokens;
  const accessTokenEncrypted = encryptToken(tokens.accessToken, context);
  const refreshTokenEncrypted = encryptToken(tokens.refreshToken, context);

  const realmChanged = await prisma.$transaction(async (tx) => {
    // Rechecked here: the company may have been cancelled during the exchange.
    // Nothing is written, so an existing connection stays exactly as it was.
    if (await isCompanyCancelledForWrite(tx, subject.companyId)) return null;

    const existing = await tx.accountingConnection.findUnique({
      where: {
        companyId_provider: {
          companyId: subject.companyId,
          provider: QBO_PROVIDER,
        },
      },
      select: { id: true, externalCompanyId: true },
    });

    // A different QuickBooks company: every stored Aera<->QBO link points at
    // records that do not exist there, so they go. Same realm: keep them.
    const changed =
      existing !== null && existing.externalCompanyId !== input.realmId;
    if (existing && changed) {
      await tx.accountingExternalMapping.deleteMany({
        where: { companyId: subject.companyId, connectionId: existing.id },
      });
    }

    const data = {
      status: "CONNECTED" as const,
      externalCompanyId: input.realmId,
      accessTokenEncrypted,
      refreshTokenEncrypted,
      accessTokenExpiresAt: tokens.accessTokenExpiresAt,
      refreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
      scopes: QBO_SCOPE,
      connectedById: subject.userId,
      lastError: null,
      ...(changed ? { lastSyncAt: null } : {}),
    };
    await tx.accountingConnection.upsert({
      where: {
        companyId_provider: {
          companyId: subject.companyId,
          provider: QBO_PROVIDER,
        },
      },
      create: {
        companyId: subject.companyId,
        provider: QBO_PROVIDER,
        ...data,
      },
      update: data,
    });
    return changed;
  });

  if (realmChanged === null) return { ok: false, reason: "COMPANY_CANCELLED" };

  logger.info(
    { companyId: subject.companyId, provider: QBO_PROVIDER, realmChanged },
    "QuickBooks connected",
  );
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Disconnect
// ---------------------------------------------------------------------------

/**
 * Wipes the tokens FIRST (so a failed revoke can never leave live credentials
 * behind), then revokes at Intuit on a best-effort basis. Mappings and the
 * realm ID are kept so reconnecting the same QuickBooks company resumes
 * without duplicates. Works even when QBO_* is not configured.
 */
export async function disconnectQbo(companyId: string, deps: QboDeps = {}) {
  const connection = await prisma.accountingConnection.findUnique({
    where: { companyId_provider: { companyId, provider: QBO_PROVIDER } },
  });
  if (!connection) {
    throw new AppError(
      "ACCOUNTING_CONNECTION_NOT_FOUND",
      "No QuickBooks connection exists for this company",
      404,
    );
  }

  let refreshToken: string | null = null;
  if (connection.refreshTokenEncrypted) {
    try {
      refreshToken = decryptToken(
        connection.refreshTokenEncrypted,
        qboTokenContext(companyId),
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

  let revoked = false;
  if (refreshToken) {
    try {
      const config = deps.config ?? loadQboConfig();
      revoked = await revokeQboToken(refreshToken, config, deps);
    } catch {
      revoked = false; // Not configured: skip the revoke, the wipe stands.
    }
  }
  logger.info(
    { companyId, provider: QBO_PROVIDER, revoked },
    "QuickBooks disconnected",
  );

  return prisma.accountingConnection.findFirstOrThrow({
    where: { id: connection.id, companyId },
    select: SAFE_CONNECTION_SELECT,
  });
}

// ---------------------------------------------------------------------------
// Access token for the 1.10b client
// ---------------------------------------------------------------------------

type Step = { kind: "token"; token: string } | { kind: "reload" };

const inFlight = new Map<string, Promise<string>>();

/**
 * Returns a plaintext access token that is valid for at least a few minutes,
 * refreshing and persisting rotated tokens when needed.
 *
 * Throws:
 *   AccountingConnectionNotConnectedError  status is not CONNECTED
 *   AccountingReconnectRequiredError       definitive rejection; status -> ERROR
 *   QboTransientError                      network/429/5xx; status unchanged
 *   AccountingNotConfiguredError           QBO_* or the encryption key missing
 *   AccountingTokenRefreshConflictError    lost the race repeatedly
 *
 * Concurrent callers for one connection share a single refresh.
 */
export function getValidQboAccessToken(
  connection: AccountingConnection,
  deps: QboDeps = {},
): Promise<string> {
  const running = inFlight.get(connection.id);
  if (running) return running;

  const promise: Promise<string> = resolveAccessToken(connection, deps).finally(
    () => {
      if (inFlight.get(connection.id) === promise) {
        inFlight.delete(connection.id);
      }
    },
  );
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
  deps: QboDeps,
): Promise<string> {
  if (start.provider !== QBO_PROVIDER) {
    throw new Error("getValidQboAccessToken requires a QuickBooks connection");
  }

  let current = start;
  for (let attempt = 0; attempt < MAX_RESOLVE_ATTEMPTS; attempt += 1) {
    if (current.status !== "CONNECTED") {
      throw new AccountingConnectionNotConnectedError(
        current.id,
        current.status,
      );
    }

    const step = isFresh(current, now(deps))
      ? await useStoredAccessToken(current)
      : await refreshOnce(current, deps);
    if (step.kind === "token") return step.token;

    // The row changed under us (another refresh, disconnect or reconnect).
    // Re-read it and decide again from what is actually stored.
    const reloaded = await prisma.accountingConnection.findFirst({
      where: { id: current.id, companyId: current.companyId },
    });
    if (!reloaded) throw new AccountingConnectionNotFoundError(current.id);
    current = reloaded;
  }
  throw new AccountingTokenRefreshConflictError();
}

async function useStoredAccessToken(
  connection: AccountingConnection,
): Promise<Step> {
  try {
    return {
      kind: "token",
      token: decryptToken(
        connection.accessTokenEncrypted as string,
        qboTokenContext(connection.companyId),
      ),
    };
  } catch (error) {
    rethrowUnlessUndecryptable(error);
    return failDefinitively(connection);
  }
}

async function refreshOnce(
  connection: AccountingConnection,
  deps: QboDeps,
): Promise<Step> {
  const config = deps.config ?? loadQboConfig();
  const context = qboTokenContext(connection.companyId);

  if (!connection.refreshTokenEncrypted) return failDefinitively(connection);

  let refreshToken: string;
  try {
    refreshToken = decryptToken(connection.refreshTokenEncrypted, context);
  } catch (error) {
    rethrowUnlessUndecryptable(error);
    return failDefinitively(connection);
  }

  // Throws QboTransientError for network/429/5xx: status stays CONNECTED.
  const result = await refreshQboTokens(refreshToken, config, deps);
  if (result.kind === "rejected") return failDefinitively(connection);

  return persistRotatedTokens(connection, result.tokens, context);
}

async function persistRotatedTokens(
  connection: AccountingConnection,
  tokens: QboTokenSet,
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
      refreshTokenExpiresAt:
        tokens.refreshTokenExpiresAt ?? connection.refreshTokenExpiresAt,
      lastError: null,
    },
  });
  return swapped.count === 1
    ? { kind: "token", token: tokens.accessToken }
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
    "QuickBooks connection marked ERROR; reconnect required",
  );
  throw new AccountingReconnectRequiredError();
}
