import { randomUUID } from "node:crypto";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { errorHandler } from "./common/errors.js";
import { env } from "./config/env.js";
import { logger } from "./common/logger.js";
import { tagRequestId } from "./common/observability.js";
import { prisma } from "./db/prisma.js";
import { accountingRouter } from "./modules/accounting/accounting.routes.js";
import { agentRouter } from "./modules/agent/agent.routes.js";
import { agreementRouter } from "./modules/agreements/agreement.routes.js";
import { authRouter } from "./modules/auth/auth.routes.js";
import { companyRouter } from "./modules/companies/company.routes.js";
import { customerRouter } from "./modules/customers/customer.routes.js";
import { dashboardRouter } from "./modules/dashboard/dashboard.routes.js";
import { exportRouter } from "./modules/exports/export.routes.js";
import {
  equipmentRouter,
  jobEquipmentRouter,
} from "./modules/equipment/equipment.routes.js";
import { jobRouter } from "./modules/jobs/job.routes.js";
import { schedulingRouter } from "./modules/scheduling/scheduling.routes.js";
import { bookingRouter } from "./modules/scheduling/booking.routes.js";
import { quoteRouter } from "./modules/quotes/quote.routes.js";
import { reportRouter } from "./modules/reports/report.routes.js";
import { invoiceRouter } from "./modules/invoices/invoice.routes.js";
import { portalRouter } from "./modules/portal/portal.routes.js";
import { pricebookRouter } from "./modules/pricebook/pricebook.routes.js";
import { paymentWebhookRouter } from "./modules/payments/payment-webhook.routes.js";
import { sandboxPaymentRouter } from "./modules/payments/sandbox.routes.js";
import { notificationRouter } from "./modules/notifications/notification.routes.js";
import { aiRouter } from "./modules/ai/ai.routes.js";
import { requestRouter } from "./modules/requests/request.routes.js";
import { trackingRouter } from "./modules/tracking/tracking.routes.js";

// OAuth callbacks carry a one-time code and a signed state in the query string.
const OAUTH_CALLBACK_PATHS = [
  "/api/v1/accounting/quickbooks/callback",
  "/api/v1/accounting/xero/callback",
] as const;

/** The path to log: callback paths lose their query string. */
function loggablePath(originalUrl: string): string {
  const callback = OAUTH_CALLBACK_PATHS.find((path) =>
    originalUrl.startsWith(path),
  );
  return callback ?? originalUrl;
}

export function buildApp() {
  const app = express();

  app.disable("x-powered-by");
  if (env.TRUST_PROXY > 0) {
    app.set("trust proxy", env.TRUST_PROXY);
  }
  app.use(helmet());

  // Phase 5: CORS allowlist from environment. If CORS_ORIGINS is set, use it;
  // otherwise, fall back to open CORS for development. Production/staging must
  // have CORS_ORIGINS set to restrict origins.
  //
  // Phase G3: Enable credentials for portal cookie-based sessions.
  // Never use origin: "*" with credentials.
  if (env.CORS_ORIGINS && env.CORS_ORIGINS.length > 0) {
    app.use(
      cors({
        origin: env.CORS_ORIGINS,
        credentials: true,
        allowedHeaders: [
          "Content-Type",
          "Authorization",
          "X-Aera-Portal",
          "Idempotency-Key",
        ],
      }),
    );
  } else if (env.NODE_ENV === "production" || env.NODE_ENV === "staging") {
    throw new Error(
      "CORS_ORIGINS must be set in production/staging environments to restrict allowed origins",
    );
  } else {
    // Development: open CORS with credentials
    app.use(
      cors({
        credentials: true,
        allowedHeaders: [
          "Content-Type",
          "Authorization",
          "X-Aera-Portal",
          "Idempotency-Key",
        ],
      }),
    );
  }

  // Phase 7.2 — payment webhooks must see the RAW body for HMAC
  // verification, so this router is mounted before express.json().
  app.use("/api/v1/payments/webhook", paymentWebhookRouter);

  app.use(express.json({ limit: "1mb" }));

  app.use((request, response, next) => {
    const requestId = request.header("x-request-id") ?? randomUUID();
    const startedAt = Date.now();

    response.setHeader("x-request-id", requestId);
    tagRequestId(requestId);
    response.on("finish", () => {
      logger.info(
        {
          requestId,
          method: request.method,
          // The QuickBooks and Xero callbacks carry a one-time OAuth code and a
          // signed state in their query strings; those must never reach the
          // logs.
          path: loggablePath(request.originalUrl),
          statusCode: response.statusCode,
          responseTimeMs: Date.now() - startedAt,
        },
        "Request completed",
      );
    });

    next();
  });

  const healthResponse = (
    _request: express.Request,
    response: express.Response,
  ) => {
    response.status(200).json({
      data: {
        status: "ok",
        service: "aera-api",
        timestamp: new Date().toISOString(),
      },
    });
  };

  const readinessResponse = async (
    _request: express.Request,
    response: express.Response,
  ) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      response.status(200).json({ data: { status: "ready" } });
    } catch (error) {
      logger.warn(
        {
          errorCode:
            error instanceof Error && "code" in error ? error.code : undefined,
        },
        "Database readiness check failed",
      );
      response.status(503).json({
        error: {
          code: "SERVICE_NOT_READY",
          message: "Database is not ready",
        },
      });
    }
  };

  app.get("/health", healthResponse);
  app.get("/api/v1/health", healthResponse);
  app.get("/api/v1/readiness", readinessResponse);

  app.use("/api/v1/accounting", accountingRouter);
  // Phase 3.1: the voice agent's credentialed API. Off by default; when off the
  // paths do not exist (plain 404, no auth challenge).
  if (env.AGENT_API_ENABLED) {
    app.use("/api/v1/agent", agentRouter);
  }
  app.use("/api/v1/agreements", agreementRouter);
  app.use("/api/v1/auth", authRouter);
  app.use("/api/v1/companies", companyRouter);
  app.use("/api/v1/customers", customerRouter);
  app.use("/api/v1/dashboard", dashboardRouter);
  app.use("/api/v1/equipment", equipmentRouter);
  app.use("/api/v1/exports", exportRouter);
  app.use("/api/v1/jobs", jobRouter);
  app.use("/api/v1/jobs", trackingRouter);
  app.use("/api/v1/jobs", jobEquipmentRouter);
  if (env.REQUESTS_ENABLED) {
    app.use("/api/v1/service-requests", requestRouter);
  }
  app.use("/api/v1/schedule", schedulingRouter);
  if (env.BOOKING_ENABLED) {
    app.use("/api/v1/booking", bookingRouter);
  }
  app.use("/api/v1/quotes", quoteRouter);
  app.use("/api/v1/reports", reportRouter);
  app.use("/api/v1/invoices", invoiceRouter);
  app.use("/api/v1/portal", portalRouter);
  app.use("/api/v1/pricebook", pricebookRouter);
  app.use("/api/v1/payments/sandbox", sandboxPaymentRouter);
  app.use("/api/v1/notifications", notificationRouter);
  app.use("/api/v1/ai", aiRouter);

  app.use((_request, response) => {
    response.status(404).json({
      error: {
        code: "NOT_FOUND",
        message: "Route not found",
      },
    });
  });

  // Add Sentry error handler AFTER routes are registered
  // Sentry error handler is already configured in instrument.ts

  app.use(errorHandler);
  return app;
}
