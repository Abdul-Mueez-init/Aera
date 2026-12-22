/**
 * Task 1.10a2 — accounting connection routes (QuickBooks Online).
 *
 * Access policy:
 *   GET  /connections                 OWNER only (tenant from the access token)
 *   POST /quickbooks/connect          OWNER only
 *   POST /quickbooks/disconnect       OWNER only
 *   POST /xero/connect                OWNER only (1.11a)
 *   POST /xero/disconnect             OWNER only (1.11a)
 *   POST /sync                        OWNER only; manual sync of the company's
 *                                     own connection (1.10c)
 *   GET  /sync-runs                   OWNER only; the company's runs
 *   GET  /sync-runs/:id               OWNER only; one run + its error rows;
 *                                     another company's run answers 404
 *   GET  /quickbooks/callback         no Aera credentials — it is Intuit's
 *                                     browser redirect. Authority comes from
 *                                     the signed state AND a fresh check that
 *                                     the state's user is still an active
 *                                     OWNER of that company. Responds with
 *                                     STATIC HTML only: no request value is
 *                                     ever echoed back.
 *   GET  /xero/callback               same model as the QuickBooks callback,
 *                                     for Xero's browser redirect (1.11a).
 * Anyone else gets 401/403 from the shared auth middleware.
 */
import { Router, type Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { requireAuth, requireRole } from "../../common/auth/auth.middleware.js";
import { logger } from "../../common/logger.js";
import {
  getSyncRun,
  listSyncRuns,
  triggerManualSync,
} from "./accounting-sync.service.js";
import {
  buildQboAuthorizeUrl,
  completeQboConnection,
  disconnectQbo,
  listAccountingConnections,
  type QboCallbackFailure,
} from "./qbo.service.js";
import {
  buildXeroAuthorizeUrl,
  completeXeroConnection,
  disconnectXero,
  type XeroCallbackFailure,
} from "./xero.service.js";

const router = Router();

// ---- rate limits ---------------------------------------------------------

const WINDOW_MS = 15 * 60 * 1000;

/** Authenticated owner routes: JSON envelope on 429. */
const accountingRateLimiter = rateLimit({
  windowMs: WINDOW_MS,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_request, response) => {
    response.status(429).json({
      error: {
        code: "RATE_LIMITED",
        message: "Too many requests. Please try again later.",
      },
    });
  },
});

/** Unauthenticated callback: static HTML on 429 (one limiter per provider). */
function makeCallbackRateLimiter(provider: CallbackProvider) {
  return rateLimit({
    windowMs: WINDOW_MS,
    limit: 30,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_request, response) => {
      sendCallbackPage(response, "RATE_LIMITED", provider);
    },
  });
}
const callbackRateLimiter = makeCallbackRateLimiter("QUICKBOOKS");
const xeroCallbackRateLimiter = makeCallbackRateLimiter("XERO");

// ---- static callback pages -------------------------------------------------

type CallbackProvider = "QUICKBOOKS" | "XERO";

type PageKey =
  | "OK"
  | QboCallbackFailure
  | XeroCallbackFailure
  | "BAD_REQUEST"
  | "RATE_LIMITED"
  | "INTERNAL";

type Page = { status: number; title: string; message: string };

// `label` is one of two fixed constants, never request data.
function buildPages(label: string): Record<PageKey, Page> {
  return {
    OK: {
      status: 200,
      title: `${label} is connected`,
      message: "You can close this page and go back to Aera.",
    },
    STATE_INVALID: {
      status: 400,
      title: "This link has expired",
      message: `Go back to Aera and start connecting ${label} again.`,
    },
    CODE_REJECTED: {
      status: 400,
      title: "This link has expired",
      message: `Go back to Aera and start connecting ${label} again.`,
    },
    BAD_REQUEST: {
      status: 400,
      title: `${label} was not connected`,
      message:
        "The connection was not completed. Go back to Aera and try again.",
    },
    NO_ORGANISATION: {
      status: 400,
      title: `No ${label} organisation was connected`,
      message: `Go back to Aera, start connecting ${label} again and tick the organisation you want to use.`,
    },
    NOT_OWNER: {
      status: 403,
      title: `Only the owner can connect ${label}`,
      message: "Sign in to Aera as the owner of the company and try again.",
    },
    COMPANY_CANCELLED: {
      status: 403,
      title: `${label} was not connected`,
      message:
        "This company's account is cancelled, so changes are turned off. Reopen the account, then try connecting again.",
    },
    PROVIDER_UNAVAILABLE: {
      status: 502,
      title: `${label} is not responding`,
      message: "Nothing was changed. Wait a minute, then try connecting again.",
    },
    NOT_CONFIGURED: {
      status: 503,
      title: `${label} is not available yet`,
      message: `Connecting ${label} is not set up on this server. Contact support.`,
    },
    RATE_LIMITED: {
      status: 429,
      title: "Too many attempts",
      message: "Wait a few minutes, then try connecting again.",
    },
    INTERNAL: {
      status: 500,
      title: "Something went wrong",
      message: "Nothing was changed. Go back to Aera and try again.",
    },
  };
}

const PAGES: Record<CallbackProvider, Record<PageKey, Page>> = {
  QUICKBOOKS: buildPages("QuickBooks"),
  XERO: buildPages("Xero"),
};

function renderPage(page: { title: string; message: string }): string {
  // Fixed strings only (no interpolation of request data), so nothing here
  // needs escaping and nothing can be reflected.
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${page.title}</title>
<style>body{font-family:system-ui,sans-serif;background:#F6F5F1;color:#151917;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}main{background:#fff;border:1px solid #DCE0DB;border-radius:18px;padding:32px;max-width:420px;margin:16px}h1{font-size:22px;margin:0 0 12px}p{font-size:16px;line-height:1.5;margin:0;color:#343B37}</style>
</head>
<body><main><h1>${page.title}</h1><p>${page.message}</p></main></body>
</html>`;
}

function sendCallbackPage(
  response: Response,
  key: PageKey,
  provider: CallbackProvider = "QUICKBOOKS",
): void {
  const page = PAGES[provider][key];
  response
    .status(page.status)
    .set({
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Content-Type": "text/html; charset=utf-8",
    })
    .send(renderPage(page));
}

// ---- routes ----------------------------------------------------------------

router.get(
  "/connections",
  accountingRateLimiter,
  requireAuth,
  requireRole("OWNER"),
  async (request, response) => {
    const connections = await listAccountingConnections(
      request.auth!.companyId,
    );
    response.status(200).json({ data: connections });
  },
);

router.post(
  "/quickbooks/connect",
  accountingRateLimiter,
  requireAuth,
  requireRole("OWNER"),
  (request, response) => {
    const { companyId, userId } = request.auth!;
    // Throws AccountingNotConfiguredError (503) when QBO_* is missing.
    const authorizeUrl = buildQboAuthorizeUrl({ companyId, userId });
    response.status(200).json({ data: { authorizeUrl } });
  },
);

router.post(
  "/quickbooks/disconnect",
  accountingRateLimiter,
  requireAuth,
  requireRole("OWNER"),
  async (request, response) => {
    const connection = await disconnectQbo(request.auth!.companyId);
    response.status(200).json({ data: connection });
  },
);

// ---- Xero connection (1.11a) ----------------------------------------------

router.post(
  "/xero/connect",
  accountingRateLimiter,
  requireAuth,
  requireRole("OWNER"),
  (request, response) => {
    const { companyId, userId } = request.auth!;
    // Throws XeroNotConfiguredError (503) when XERO_* is missing.
    const authorizeUrl = buildXeroAuthorizeUrl({ companyId, userId });
    response.status(200).json({ data: { authorizeUrl } });
  },
);

router.post(
  "/xero/disconnect",
  accountingRateLimiter,
  requireAuth,
  requireRole("OWNER"),
  async (request, response) => {
    const connection = await disconnectXero(request.auth!.companyId);
    response.status(200).json({ data: connection });
  },
);

// ---- manual sync + run history (1.10c) ---------------------------------------

// Strict: a body that names a connection, company or anything else is refused,
// so the connection can only ever be the caller's own, found by provider.
const syncBodySchema = z
  .object({ provider: z.enum(["QUICKBOOKS_ONLINE", "XERO"]) })
  .strict();

const syncRunListSchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().positive().max(100).default(20),
});

const syncRunParamsSchema = z.object({ id: z.string().uuid() });

function sendValidationError(response: Response, error: z.ZodError): void {
  response.status(422).json({
    error: {
      code: "VALIDATION_FAILED",
      message: error.issues.map((issue) => issue.message).join(", "),
    },
  });
}

router.post(
  "/sync",
  accountingRateLimiter,
  requireAuth,
  requireRole("OWNER"),
  async (request, response) => {
    const body = syncBodySchema.safeParse(request.body);
    if (!body.success) {
      sendValidationError(response, body.error);
      return;
    }
    const run = await triggerManualSync(
      request.auth!.companyId,
      body.data.provider,
    );
    response.status(200).json({ data: run });
  },
);

router.get(
  "/sync-runs",
  accountingRateLimiter,
  requireAuth,
  requireRole("OWNER"),
  async (request, response) => {
    const query = syncRunListSchema.safeParse(request.query);
    if (!query.success) {
      sendValidationError(response, query.error);
      return;
    }
    const runs = await listSyncRuns(
      request.auth!.companyId,
      query.data.page,
      query.data.pageSize,
    );
    response.status(200).json({ data: runs });
  },
);

router.get(
  "/sync-runs/:id",
  accountingRateLimiter,
  requireAuth,
  requireRole("OWNER"),
  async (request, response) => {
    const params = syncRunParamsSchema.safeParse(request.params);
    if (!params.success) {
      sendValidationError(response, params.error);
      return;
    }
    const run = await getSyncRun(request.auth!.companyId, params.data.id);
    response.status(200).json({ data: run });
  },
);

const callbackQuerySchema = z.object({
  code: z.string().min(1).max(2048),
  realmId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  state: z.string().min(1).max(1024),
});

router.get(
  "/quickbooks/callback",
  callbackRateLimiter,
  async (request, response) => {
    try {
      const query = callbackQuerySchema.safeParse(request.query);
      if (!query.success) {
        sendCallbackPage(response, "BAD_REQUEST");
        return;
      }
      const outcome = await completeQboConnection(query.data);
      sendCallbackPage(response, outcome.ok ? "OK" : outcome.reason);
    } catch (error) {
      // Log the error kind only: never the query string, code, state or tokens.
      logger.error(
        { errorName: error instanceof Error ? error.name : "unknown" },
        "QuickBooks callback failed unexpectedly",
      );
      sendCallbackPage(response, "INTERNAL");
    }
  },
);

// Xero sends `code` and `state` (plus `scope` / `session_state`, ignored) —
// or `error` + `state` when the user declines, which fails this schema and
// renders the generic "not connected" page. No tenant value is accepted from
// the query: the tenant comes from Xero's /connections response.
const xeroCallbackQuerySchema = z.object({
  code: z.string().min(1).max(2048),
  state: z.string().min(1).max(1024),
});

router.get(
  "/xero/callback",
  xeroCallbackRateLimiter,
  async (request, response) => {
    try {
      const query = xeroCallbackQuerySchema.safeParse(request.query);
      if (!query.success) {
        sendCallbackPage(response, "BAD_REQUEST", "XERO");
        return;
      }
      const outcome = await completeXeroConnection(query.data);
      sendCallbackPage(response, outcome.ok ? "OK" : outcome.reason, "XERO");
    } catch (error) {
      // Log the error kind only: never the query string, code, state or tokens.
      logger.error(
        { errorName: error instanceof Error ? error.name : "unknown" },
        "Xero callback failed unexpectedly",
      );
      sendCallbackPage(response, "INTERNAL", "XERO");
    }
  },
);

export { router as accountingRouter };
