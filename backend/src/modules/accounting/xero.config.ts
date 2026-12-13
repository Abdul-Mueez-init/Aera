/**
 * Task 1.11a — Xero OAuth configuration.
 *
 * The three XERO_* variables are read LAZILY, on each call, and are
 * deliberately NOT part of the boot-time schema in config/env.ts: the API must
 * start without them (same approach as the QBO_* variables in qbo.config.ts and
 * ACCOUNTING_TOKEN_ENCRYPTION_KEY in common/crypto/token-cipher.ts). A missing
 * or malformed value makes the Xero connect flow answer 503; nothing else in
 * the API is affected.
 *
 * Secrecy: values are never logged and never placed in an error message — the
 * log line names the variables that are missing, never their contents.
 */
import { logger } from "../../common/logger.js";
import { AccountingNotConfiguredError } from "./qbo.config.js";

export const XERO_PROVIDER = "XERO" as const;
export const XERO_PROVIDER_LABEL = "Xero";
/**
 * Space-separated, as Xero expects.
 *
 * NOTE: Xero apps created on or after 2 March 2026 reject the broad
 * `accounting.transactions` scope (granular scopes only). This is the scope
 * the task specified; see the 1.11a report for the one-line change if the
 * Xero app turns out to be a post-cutoff app.
 */
export const XERO_SCOPE =
  "offline_access accounting.contacts accounting.invoices accounting.payments accounting.settings";

export interface XeroConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

/** Xero endpoints. Injectable so tests never touch the real network. */
export interface XeroEndpoints {
  authorizeUrl: string;
  tokenUrl: string;
  /** Base for GET /connections and DELETE /connections/{id}. */
  connectionsUrl: string;
}

export const XERO_DEFAULT_ENDPOINTS: XeroEndpoints = {
  authorizeUrl: "https://login.xero.com/identity/connect/authorize",
  tokenUrl: "https://identity.xero.com/connect/token",
  connectionsUrl: "https://api.xero.com/connections",
};

/** Xero refresh tokens live 60 days (and rotate on every use). */
export const XERO_REFRESH_TOKEN_LIFETIME_MS = 60 * 24 * 60 * 60 * 1000;

/** Thrown (503) when the XERO_* variables are missing or malformed. */
export class XeroNotConfiguredError extends AccountingNotConfiguredError {
  constructor() {
    super(XERO_PROVIDER_LABEL);
    this.name = "XeroNotConfiguredError";
  }
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1";
}

/**
 * Reads and validates the XERO_* variables. Throws
 * {@link XeroNotConfiguredError} when any is missing or malformed. The
 * redirect URI must be https; plain http is tolerated only for a loopback
 * host (local development), since Xero has no sandbox/production switch.
 */
export function loadXeroConfig(
  source: NodeJS.ProcessEnv = process.env,
): XeroConfig {
  const clientId = source.XERO_CLIENT_ID?.trim();
  const clientSecret = source.XERO_CLIENT_SECRET?.trim();
  const redirectUri = source.XERO_REDIRECT_URI?.trim();

  const problems: string[] = [];
  if (!clientId) problems.push("XERO_CLIENT_ID");
  if (!clientSecret) problems.push("XERO_CLIENT_SECRET");
  if (!redirectUri) problems.push("XERO_REDIRECT_URI");

  if (redirectUri) {
    let redirectOk = false;
    try {
      const url = new URL(redirectUri);
      redirectOk =
        url.protocol === "https:" ||
        (url.protocol === "http:" && isLoopbackHost(url.hostname));
    } catch {
      redirectOk = false;
    }
    if (!redirectOk) problems.push("XERO_REDIRECT_URI");
  }

  if (problems.length > 0 || !clientId || !clientSecret || !redirectUri) {
    logger.warn(
      { variables: [...new Set(problems)] },
      "Xero OAuth is not configured correctly",
    );
    throw new XeroNotConfiguredError();
  }
  return { clientId, clientSecret, redirectUri };
}
