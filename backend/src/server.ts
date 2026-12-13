import { buildApp } from "./app.js";
import { env } from "./config/env.js";
import { logger } from "./common/logger.js";
import { registerAccountingProviders } from "./modules/accounting/accounting.bootstrap.js";
import { startInvoiceReminderScheduler } from "./modules/invoices/invoice-reminder.service.js";
import { startPortalSweepScheduler } from "./modules/portal/portal-sweep.service.js";
import { startPaymentOperationScheduler } from "./modules/payments/payment-operation.service.js";
import { startPaymentSessionScheduler } from "./modules/payments/payment-session.service.js";
import { startBookingSweepScheduler } from "./modules/scheduling/booking.service.js";
import { inProcessQueue } from "./queue/in-process-queue.adapter.js";
import { startNotificationOutboxScheduler } from "./modules/notifications/notification-outbox.service.js";

const SHUTDOWN_TIMEOUT_MS = 10_000;

const app = buildApp();

// Wires accounting provider clients into the sync engine's registry. Here, not
// in buildApp(), so tests can register fakes (see accounting.bootstrap.ts).
registerAccountingProviders();

let stopInvoiceReminders: (() => void) | undefined;
let stopPortalSweep: (() => void) | undefined;
let stopPaymentOperations: (() => void) | undefined;
let stopPaymentSessions: (() => void) | undefined;
let stopBookingSweep: (() => void) | undefined;
let stopNotificationOutbox: (() => void) | undefined;

const server = app.listen(env.PORT, env.HOST, () => {
  logger.info(
    { host: env.HOST, port: env.PORT, environment: env.NODE_ENV },
    "Aera API server started",
  );

  // Started here, not in buildApp(), so tests never spin up timers.
  if (env.INVOICE_REMINDERS_ENABLED) {
    stopInvoiceReminders = startInvoiceReminderScheduler();
  }

  if (env.PORTAL_SWEEP_ENABLED) {
    stopPortalSweep = startPortalSweepScheduler();
  }

  if (env.PAYMENT_OPERATIONS_ENABLED) {
    stopPaymentOperations = startPaymentOperationScheduler();
  }

  if (env.ONLINE_PAYMENTS_ENABLED) {
    stopPaymentSessions = startPaymentSessionScheduler();
  }

  if (env.BOOKING_ENABLED) {
    stopBookingSweep = startBookingSweepScheduler();
  }
  if (env.NOTIFICATION_OUTBOX_ENABLED) {
    stopNotificationOutbox = startNotificationOutboxScheduler();
  }
});

// Fail loudly if the port is taken / not bindable instead of hanging silently.
server.on("error", (error) => {
  logger.fatal({ err: error }, "HTTP server failed to start");
  process.exit(1);
});

let shuttingDown = false;

// Graceful shutdown: stop accepting new connections, drain, flush Sentry, exit.
const shutdown = async (signal: string): Promise<void> => {
  // A second SIGINT/SIGTERM must not start a second shutdown.
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  logger.info({ signal }, "Shutdown signal received");

  // The watchdog starts HERE, when shutdown begins. (It used to be armed at
  // module load, which force-killed a healthy server 10s after every start.)
  const forceExitTimer = setTimeout(() => {
    logger.warn("Forced shutdown after timeout");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExitTimer.unref();

  stopInvoiceReminders?.();
  stopPortalSweep?.();
  stopPaymentOperations?.();
  stopPaymentSessions?.();
  stopBookingSweep?.();
  stopNotificationOutbox?.();

  // Stop accepting new connections. server.close() only resolves once every
  // connection ends, and idle keep-alive sockets would otherwise hold it open
  // until the watchdog fires, so drop those immediately.
  await new Promise<void>((resolve) => {
    server.close((error) => {
      if (error) {
        logger.warn({ err: error }, "HTTP server close reported an error");
      } else {
        logger.info("HTTP server closed");
      }
      resolve();
    });
    server.closeIdleConnections();
  });

  // Give the in-process queue a bounded chance to finish work already
  // accepted (handshake codes, password resets, notifications) instead
  // of dropping it mid-flight. The queue is non-durable by design
  // (ADR-009), so anything still queued after the bound is lost either
  // way — this only rescues work that is about to complete.
  try {
    await Promise.race([
      inProcessQueue.onIdle(),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
    logger.info("Notification queue drained");
  } catch (error) {
    logger.warn({ err: error }, "Notification queue drain failed");
  }

  // Flush pending Sentry events (2 second timeout)
  try {
    const Sentry = await import("@sentry/node");
    await Sentry.close(2000);
    logger.info("Sentry flushed");
  } catch (error) {
    // Sentry might not be initialized (no DSN) - that's fine
    logger.debug({ err: error }, "Sentry flush skipped or failed");
  }

  logger.info("Shutdown complete");
  process.exit(0);
};

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
