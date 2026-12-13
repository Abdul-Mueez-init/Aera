/**
 * Task 1.10a2 — QuickBooks Online OAuth configuration.
 *
 * The four QBO_* variables are read LAZILY, on each call, and are deliberately
 * NOT part of the boot-time schema in config/env.ts: the API must start without
 * them (same approach as ACCOUNTING_TOKEN_ENCRYPTION_KEY in
 * common/crypto/token-cipher.ts). A missing or malformed value makes the
 * accounting connect flow answer 503; nothing else in the API is affected.
 *
 * Secrecy: values are never logged and never placed in an error message — the
 * log line names the variables that are missing, never their contents.
 */
import { AppError } from "../../common/errors.js";
import { logger } from "../../common/logger.js";

export const QBO_PROVIDER = "QUICKBOOKS_ONLINE" as const;
export const QBO_SCOPE = "com.intuit.quickbooks.accounting";

export type QboEnvironment = "sandbox" | "production";

export interface QboConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  environment: QboEnvironment;
  /** Accounting API base URL for the environment (used by the 1.10b client). */
  apiBaseUrl: string;
}

/** Intuit OAuth endpoints. Injectable so tests never touch the real network. */
export interface QboEndpoints {
  authorizeUrl: string;
  tokenUrl: string;
  revokeUrl: string;
}

// Intuit uses the same OAuth endpoints for sandbox and production; only the
// client keys and the accounting API host differ.
export const QBO_DEFAULT_ENDPOINTS: QboEndpoints = {
  authorizeUrl: "https://appcenter.intuit.com/connect/oauth2",
  tokenUrl: "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer",
  revokeUrl: "https://developer.api.intuit.com/v2/oauth2/tokens/revoke",
};

const API_BASE_URLS: Record<QboEnvironment, string> = {
  sandbox: "https://sandbox-quickbooks.api.intuit.com",
  production: "https://quickbooks.api.intuit.com",
};

/** The accounting integration cannot run on this server (503). */
export class AccountingNotConfiguredError extends AppError {
  constructor(providerLabel = "QuickBooks") {
    super(
      "ACCOUNTING_NOT_CONFIGURED",
      `${providerLabel} connections are not available on this server right now`,
      503,
    );
    this.name = "AccountingNotConfiguredError";
  }
}

/**
 * Reads and validates the QBO_* variables. Throws
 * {@link AccountingNotConfiguredError} when any is missing or malformed.
 */
export function loadQboConfig(
  source: NodeJS.ProcessEnv = process.env,
): QboConfig {
  const clientId = source.QBO_CLIENT_ID?.trim();
  const clientSecret = source.QBO_CLIENT_SECRET?.trim();
  const redirectUri = source.QBO_REDIRECT_URI?.trim();
  const rawEnvironment = source.QBO_ENVIRONMENT?.trim() || "sandbox";

  const problems: string[] = [];
  if (!clientId) problems.push("QBO_CLIENT_ID");
  if (!clientSecret) problems.push("QBO_CLIENT_SECRET");
  if (!redirectUri) problems.push("QBO_REDIRECT_URI");
  if (rawEnvironment !== "sandbox" && rawEnvironment !== "production") {
    problems.push("QBO_ENVIRONMENT");
  }

  let redirectOk = Boolean(redirectUri);
  if (redirectUri) {
    try {
      const url = new URL(redirectUri);
      const httpsOk = url.protocol === "https:";
      // http is tolerated for local sandbox work only.
      const httpOk =
        url.protocol === "http:" && rawEnvironment !== "production";
      redirectOk = httpsOk || httpOk;
    } catch {
      redirectOk = false;
    }
    if (!redirectOk) problems.push("QBO_REDIRECT_URI");
  }

  if (problems.length > 0 || !clientId || !clientSecret || !redirectUri) {
    logger.warn(
      { variables: [...new Set(problems)] },
      "QuickBooks OAuth is not configured correctly",
    );
    throw new AccountingNotConfiguredError();
  }

  const environment = rawEnvironment as QboEnvironment;
  return {
    clientId,
    clientSecret,
    redirectUri,
    environment,
    apiBaseUrl: API_BASE_URLS[environment],
  };
}
