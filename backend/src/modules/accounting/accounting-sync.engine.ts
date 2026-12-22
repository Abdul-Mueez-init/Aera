import { isCompanyCancelled } from "../../common/company-state.js";
import { logger } from "../../common/logger.js";
import { captureBackgroundError } from "../../common/observability.js";
import { prisma } from "../../db/prisma.js";
import type {
  AccountingConnection,
  AccountingEntityType,
  AccountingExternalMapping,
  AccountingSyncRun,
  AccountingSyncStatus,
  AccountingSyncTrigger,
  Customer,
  Invoice,
  InvoiceItem,
  InvoiceStatus,
} from "../../generated/prisma/index.js";
import type {
  AccountingProviderClient,
  ExternalRecordRef,
} from "./accounting-provider.port.js";
import {
  accountingProviderRegistry,
  type AccountingProviderRegistry,
} from "./accounting-provider.registry.js";
import {
  AccountingCompanyCancelledError,
  AccountingConnectionNotConnectedError,
  AccountingConnectionNotFoundError,
  AccountingRecordSyncError,
  AccountingSyncRunInProgressError,
} from "./accounting-sync.errors.js";
import {
  normalizeEmail,
  toCustomerDto,
  toInvoiceDto,
  toPaymentDto,
} from "./accounting-sync.mappers.js";

/**
 * Accounting sync engine (task 1.9) — provider-agnostic, one connection per run.
 *
 * SOURCE OF TRUTH. Aera -> accounting only. The engine never reads accounting
 * data back into Aera. The one external read, `findCustomerByEmail`, exists
 * solely so an existing external customer is linked instead of duplicated.
 *
 * ORDER AND SCOPE (one company: the connection's own, never client-supplied).
 *   1. Customers  — status ACTIVE and not soft-deleted (archived are not synced).
 *   2. Invoices   — status ISSUED, PARTIALLY_PAID, PAID or OVERDUE, belonging to
 *                   a non-archived customer. DRAFT and VOID are never sent.
 *   3. Payments   — ledger rows of in-scope invoices that are already mapped.
 *
 * MATCHING AND THE SKIP RULE (per record, keyed by the mapping table).
 *   - Mapping exists: if the row's `updatedAt` <= mapping.lastSyncedAt the row is
 *     SKIPPED; otherwise the external record is UPDATED. A mapping with a null
 *     lastSyncedAt is always updated.
 *   - No mapping, customers: look up an external customer by email. Found ->
 *     ADOPT it (write the mapping, count it as updated, push no data — the
 *     owner's existing accounting data is never overwritten by a link). Not
 *     found -> CREATE it and write the mapping.
 *   - No mapping, invoices/payments: CREATE and write the mapping.
 *   - Payments are an immutable ledger (no `updatedAt`), so a mapped payment is
 *     always skipped.
 *   - `lastSyncedAt` is stamped with the run's START time, not the time of the
 *     write: a row edited while the run is in flight then has updatedAt > the
 *     stamp and is picked up next run instead of being silently missed.
 *
 * ERROR POLICY. Each record runs in its own try/catch. A failure writes one
 * AccountingSyncError row (entity type, local ID, message) and the run
 * continues. Final status: SUCCEEDED (no failures), PARTIAL (some failed, some
 * succeeded or were skipped), FAILED (every record failed, or the engine itself
 * aborted). The connection's lastSyncAt is set on SUCCEEDED/PARTIAL and its
 * lastError on PARTIAL/FAILED (cleared on SUCCEEDED).
 *
 * STALE-RUN RECOVERY. A process that dies mid-run leaves its run RUNNING
 * forever, which would block the connection permanently. When a new run
 * starts, any RUNNING run for the connection whose `startedAt` is more than
 * 30 minutes old is marked FAILED ("stale run recovered") and no longer
 * blocks. A fresher RUNNING run still does. This is a time heuristic: a
 * healthy run longer than 30 minutes would be wrongly recovered, and its
 * worker's own finishRun would later overwrite the recovered row.
 *
 * CANCELLED COMPANY. Read from the database before every batch. A run that
 * sees the cancel stops there: it ends PARTIAL if it created or updated
 * anything, else FAILED, and the connection row is left untouched. A batch
 * already under way is finished (at most `batchSize` records). Mappings written
 * so far are kept, so a sync after reopen continues without duplicates.
 *
 * REFUSALS (thrown, no run row): connection not found, company cancelled,
 * connection not CONNECTED, or a run for the connection already RUNNING (and
 * not stale).
 */

const DEFAULT_BATCH_SIZE = 200;
/** A RUNNING run older than this is presumed dead (see STALE-RUN RECOVERY). */
const STALE_RUN_AFTER_MS = 30 * 60 * 1000;
const STALE_RUN_ERROR_SUMMARY = "stale run recovered";
const MAX_ERROR_MESSAGE_LENGTH = 1000;
const CANCELLED_STOP_SUMMARY =
  "Sync stopped: the company account is cancelled. Reopen it, then sync again.";

/** Thrown between batches to end a run; never leaves this module. */
class StoppedForCancellation extends Error {}

/** Invoice statuses that represent a real, issued receivable. */
const SYNCABLE_INVOICE_STATUSES: InvoiceStatus[] = [
  "ISSUED",
  "PARTIALLY_PAID",
  "PAID",
  "OVERDUE",
];

export interface RunAccountingSyncDeps {
  /** Defaults to the process-wide registry. Tests pass their own. */
  registry?: AccountingProviderRegistry;
  /** Rows fetched per page; bounds memory and query size. */
  batchSize?: number;
}

export interface AccountingSyncRunResult {
  runId: string;
  status: AccountingSyncStatus;
  createdCount: number;
  updatedCount: number;
  skippedCount: number;
  failedCount: number;
  errorSummary: string | null;
}

type Outcome = "created" | "updated" | "skipped";
type Counts = Record<Outcome | "failed", number>;

interface SyncContext {
  companyId: string;
  connectionId: string;
  runId: string;
  /** Stamped as lastSyncedAt on every mapping this run writes (see header). */
  syncedAt: Date;
  timeZone: string;
  client: AccountingProviderClient;
  batchSize: number;
  counts: Counts;
}

export async function runAccountingSync(
  connectionId: string,
  trigger: AccountingSyncTrigger,
  deps: RunAccountingSyncDeps = {},
): Promise<AccountingSyncRunResult> {
  const registry = deps.registry ?? accountingProviderRegistry;
  const { connection, run, recoveredRunIds } = await startRun(
    connectionId,
    trigger,
  );
  if (recoveredRunIds.length > 0) {
    logger.warn(
      {
        companyId: connection.companyId,
        connectionId,
        recoveredRunIds,
        newRunId: run.id,
      },
      "Accounting sync: stale RUNNING run(s) marked FAILED",
    );
  }
  const counts: Counts = { created: 0, updated: 0, skipped: 0, failed: 0 };
  let engineFailure: string | null = null;
  let stoppedForCancellation = false;

  try {
    const client = await registry.resolve(connection);
    const company = await prisma.company.findUniqueOrThrow({
      where: { id: connection.companyId },
      select: { timezone: true },
    });
    const context: SyncContext = {
      companyId: connection.companyId,
      connectionId: connection.id,
      runId: run.id,
      syncedAt: run.startedAt,
      timeZone: company.timezone,
      client,
      batchSize: deps.batchSize ?? DEFAULT_BATCH_SIZE,
      counts,
    };
    await syncCustomers(context);
    await syncInvoices(context);
    await syncPayments(context);
  } catch (error) {
    if (error instanceof StoppedForCancellation) {
      stoppedForCancellation = true;
      logger.info(
        { companyId: connection.companyId, connectionId, runId: run.id },
        "Accounting sync stopped: company is cancelled",
      );
    } else {
      engineFailure = describeError(error);
      logger.error(
        {
          err: error,
          companyId: connection.companyId,
          connectionId,
          runId: run.id,
        },
        "Accounting sync aborted",
      );
      captureBackgroundError(error, "accounting-sync", {
        companyId: connection.companyId,
        connectionId,
        runId: run.id,
      });
    }
  }

  return finishRun(
    connection,
    run,
    counts,
    engineFailure,
    stoppedForCancellation,
  );
}

/**
 * Refuses unless the connection is CONNECTED and has no RUNNING run, and
 * creates the RUNNING run — atomically. The check-then-create is serialized
 * per connection with a transaction-scoped advisory lock (same technique as
 * booking.service.ts), because there is no database constraint that limits a
 * connection to one RUNNING run. A second caller blocks on the lock until the
 * first commits its RUNNING row, then sees it and is refused.
 *
 * Stale RUNNING runs (see STALE-RUN RECOVERY in the header) are failed inside
 * the same lock, before the RUNNING check, so recovery and the check cannot
 * interleave with another caller's start. Recovery only happens for a
 * CONNECTED connection: a refused start changes nothing.
 */
async function startRun(connectionId: string, trigger: AccountingSyncTrigger) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`accounting-sync:${connectionId}`}))`;

    const connection = await tx.accountingConnection.findUnique({
      where: { id: connectionId },
    });
    if (!connection) {
      throw new AccountingConnectionNotFoundError(connectionId);
    }
    const company = await tx.company.findUniqueOrThrow({
      where: { id: connection.companyId },
      select: { cancelledAt: true },
    });
    if (company.cancelledAt !== null) {
      throw new AccountingCompanyCancelledError();
    }
    if (connection.status !== "CONNECTED") {
      throw new AccountingConnectionNotConnectedError(
        connectionId,
        connection.status,
      );
    }

    const now = new Date();
    const stale = await tx.accountingSyncRun.findMany({
      where: {
        connectionId,
        companyId: connection.companyId,
        status: "RUNNING",
        startedAt: { lt: new Date(now.getTime() - STALE_RUN_AFTER_MS) },
      },
      select: { id: true },
    });
    const recoveredRunIds = stale.map((row) => row.id);
    if (recoveredRunIds.length > 0) {
      await tx.accountingSyncRun.updateMany({
        where: {
          id: { in: recoveredRunIds },
          companyId: connection.companyId,
          status: "RUNNING",
        },
        data: {
          status: "FAILED",
          finishedAt: now,
          errorSummary: STALE_RUN_ERROR_SUMMARY,
        },
      });
    }

    const running = await tx.accountingSyncRun.findFirst({
      where: {
        connectionId,
        companyId: connection.companyId,
        status: "RUNNING",
      },
      select: { id: true },
    });
    if (running) {
      throw new AccountingSyncRunInProgressError(connectionId, running.id);
    }

    const run = await tx.accountingSyncRun.create({
      data: {
        companyId: connection.companyId,
        connectionId,
        trigger,
        status: "RUNNING",
        startedAt: now,
      },
    });
    return { connection, run, recoveredRunIds };
  });
}

async function finishRun(
  connection: AccountingConnection,
  run: AccountingSyncRun,
  counts: Counts,
  engineFailure: string | null,
  stoppedForCancellation: boolean,
): Promise<AccountingSyncRunResult> {
  const status = stoppedForCancellation
    ? counts.created + counts.updated > 0
      ? "PARTIAL"
      : "FAILED"
    : deriveStatus(counts, engineFailure !== null);
  const errorSummary = stoppedForCancellation
    ? CANCELLED_STOP_SUMMARY
    : engineFailure !== null
      ? `Sync aborted: ${engineFailure}`
      : counts.failed > 0
        ? `${counts.failed} record(s) failed; see this run's error rows`
        : null;
  const finishedAt = new Date();

  // A run stopped by cancellation leaves the connection row as it was.
  const connectionUpdate = stoppedForCancellation
    ? []
    : [
        prisma.accountingConnection.update({
          where: {
            id_companyId: {
              id: connection.id,
              companyId: connection.companyId,
            },
          },
          data:
            status === "FAILED"
              ? { lastError: errorSummary }
              : { lastSyncAt: finishedAt, lastError: errorSummary },
        }),
      ];
  // One transaction: the run must never be left RUNNING while the connection
  // already shows the outcome, because a lingering RUNNING row blocks all
  // future runs for the connection.
  await prisma.$transaction([
    prisma.accountingSyncRun.update({
      where: { id_companyId: { id: run.id, companyId: run.companyId } },
      data: {
        status,
        finishedAt,
        createdCount: counts.created,
        updatedCount: counts.updated,
        skippedCount: counts.skipped,
        failedCount: counts.failed,
        errorSummary,
      },
    }),
    ...connectionUpdate,
  ]);

  return {
    runId: run.id,
    status,
    createdCount: counts.created,
    updatedCount: counts.updated,
    skippedCount: counts.skipped,
    failedCount: counts.failed,
    errorSummary,
  };
}

/**
 * FAILED when the engine aborted or every record failed (skipped records
 * count as healthy — they synced fine earlier). A run with no records at all
 * is a SUCCEEDED no-op.
 */
function deriveStatus(
  counts: Counts,
  engineAborted: boolean,
): AccountingSyncStatus {
  if (engineAborted) return "FAILED";
  if (counts.failed === 0) return "SUCCEEDED";
  const healthy = counts.created + counts.updated + counts.skipped;
  return healthy === 0 ? "FAILED" : "PARTIAL";
}

async function stopIfCancelled(context: SyncContext): Promise<void> {
  if (await isCompanyCancelled(context.companyId)) {
    throw new StoppedForCancellation();
  }
}

// ---------------------------------------------------------------- customers

async function syncCustomers(context: SyncContext): Promise<void> {
  const pagesOfCustomers = pages(context.batchSize, (take, cursor) =>
    prisma.customer.findMany({
      where: {
        companyId: context.companyId,
        status: "ACTIVE",
        deletedAt: null,
      },
      orderBy: { id: "asc" },
      take,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    }),
  );
  for await (const customers of pagesOfCustomers) {
    await stopIfCancelled(context);
    const mappings = await loadMappings(
      context,
      "CUSTOMER",
      customers.map((customer) => customer.id),
    );
    for (const customer of customers) {
      await processRecord(context, "CUSTOMER", customer.id, () =>
        syncCustomer(context, customer, mappings.get(customer.id)),
      );
    }
  }
}

async function syncCustomer(
  context: SyncContext,
  customer: Customer,
  mapping: AccountingExternalMapping | undefined,
): Promise<Outcome> {
  if (mapping) {
    if (isUnchangedSinceLastSync(customer.updatedAt, mapping)) return "skipped";
    const ref = await context.client.updateCustomer(
      toExternalRef(mapping),
      toCustomerDto(customer),
    );
    await markSynced(context, mapping, ref);
    return "updated";
  }

  const email = normalizeEmail(customer.email);
  if (email) {
    const existing = await context.client.findCustomerByEmail(email);
    if (existing) {
      await assertExternalNotLinkedElsewhere(
        context,
        "CUSTOMER",
        existing.externalId,
        customer.id,
      );
      await createMapping(context, "CUSTOMER", customer.id, existing);
      return "updated";
    }
  }

  const created = await context.client.createCustomer(toCustomerDto(customer));
  await createMapping(context, "CUSTOMER", customer.id, created);
  return "created";
}

// ----------------------------------------------------------------- invoices

type InvoiceWithItems = Invoice & { items: InvoiceItem[] };

async function syncInvoices(context: SyncContext): Promise<void> {
  const pagesOfInvoices = pages(context.batchSize, (take, cursor) =>
    prisma.invoice.findMany({
      where: {
        companyId: context.companyId,
        status: { in: SYNCABLE_INVOICE_STATUSES },
        customer: { status: "ACTIVE", deletedAt: null },
      },
      include: { items: { orderBy: { sortOrder: "asc" } } },
      orderBy: { id: "asc" },
      take,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    }),
  );
  for await (const invoices of pagesOfInvoices) {
    await stopIfCancelled(context);
    const invoiceMappings = await loadMappings(
      context,
      "INVOICE",
      invoices.map((invoice) => invoice.id),
    );
    const customerMappings = await loadMappings(context, "CUSTOMER", [
      ...new Set(invoices.map((invoice) => invoice.customerId)),
    ]);
    for (const invoice of invoices) {
      await processRecord(context, "INVOICE", invoice.id, () =>
        syncInvoice(
          context,
          invoice,
          invoiceMappings.get(invoice.id),
          customerMappings.get(invoice.customerId),
        ),
      );
    }
  }
}

async function syncInvoice(
  context: SyncContext,
  invoice: InvoiceWithItems,
  mapping: AccountingExternalMapping | undefined,
  customerMapping: AccountingExternalMapping | undefined,
): Promise<Outcome> {
  if (mapping && isUnchangedSinceLastSync(invoice.updatedAt, mapping)) {
    return "skipped";
  }
  if (!customerMapping) {
    throw new AccountingRecordSyncError(
      `Customer ${invoice.customerId} is not synced to the accounting system, so invoice ${invoice.invoiceNumber} cannot be sent`,
    );
  }
  const dto = toInvoiceDto(
    invoice,
    customerMapping.externalId,
    context.timeZone,
  );

  if (mapping) {
    const ref = await context.client.updateInvoice(toExternalRef(mapping), dto);
    await markSynced(context, mapping, ref);
    return "updated";
  }
  const created = await context.client.createInvoice(dto);
  await createMapping(context, "INVOICE", invoice.id, created);
  return "created";
}

// ----------------------------------------------------------------- payments

async function syncPayments(context: SyncContext): Promise<void> {
  const pagesOfPayments = pages(context.batchSize, (take, cursor) =>
    prisma.payment.findMany({
      where: {
        companyId: context.companyId,
        invoice: {
          status: { in: SYNCABLE_INVOICE_STATUSES },
          customer: { status: "ACTIVE", deletedAt: null },
        },
      },
      include: { invoice: { select: { customerId: true } } },
      orderBy: { id: "asc" },
      take,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    }),
  );
  for await (const payments of pagesOfPayments) {
    await stopIfCancelled(context);
    const paymentMappings = await loadMappings(
      context,
      "PAYMENT",
      payments.map((payment) => payment.id),
    );
    const invoiceMappings = await loadMappings(context, "INVOICE", [
      ...new Set(payments.map((payment) => payment.invoiceId)),
    ]);
    const customerMappings = await loadMappings(context, "CUSTOMER", [
      ...new Set(payments.map((payment) => payment.invoice.customerId)),
    ]);
    for (const payment of payments) {
      // The ledger is immutable: once a payment is mapped it never changes.
      if (paymentMappings.has(payment.id)) {
        context.counts.skipped += 1;
        continue;
      }
      const invoiceMapping = invoiceMappings.get(payment.invoiceId);
      // Not attempted: its invoice is not in the accounting system (that
      // invoice already recorded its own failure). Payments are retried on
      // the next run once the invoice has synced.
      if (!invoiceMapping) continue;

      await processRecord(context, "PAYMENT", payment.id, async () => {
        const customerMapping = customerMappings.get(
          payment.invoice.customerId,
        );
        if (!customerMapping) {
          throw new AccountingRecordSyncError(
            `Customer ${payment.invoice.customerId} is not synced to the accounting system, so a payment on invoice ${payment.invoiceId} cannot be sent`,
          );
        }
        const created = await context.client.createPayment(
          toPaymentDto(
            payment,
            invoiceMapping.externalId,
            customerMapping.externalId,
            context.timeZone,
          ),
        );
        await createMapping(context, "PAYMENT", payment.id, created);
        return "created";
      });
    }
  }
}

// ------------------------------------------------------------------ helpers

/**
 * Runs one record's work. Any throw becomes an error row and the run carries
 * on. A failure to WRITE the error row is deliberately not caught: if the
 * database itself is failing the run cannot continue meaningfully, so it
 * propagates to the engine-level handler.
 */
async function processRecord(
  context: SyncContext,
  entityType: AccountingEntityType,
  localId: string,
  work: () => Promise<Outcome>,
): Promise<void> {
  try {
    context.counts[await work()] += 1;
  } catch (error) {
    context.counts.failed += 1;
    await prisma.accountingSyncError.create({
      data: {
        companyId: context.companyId,
        runId: context.runId,
        entityType,
        localId,
        externalId:
          error instanceof AccountingRecordSyncError
            ? error.externalId
            : undefined,
        message: describeError(error),
      },
    });
    // Identifiers only: provider messages can contain customer data, so the
    // message lives in the error row, not in logs.
    logger.warn(
      {
        companyId: context.companyId,
        connectionId: context.connectionId,
        runId: context.runId,
        entityType,
        localId,
      },
      "Accounting sync: record failed",
    );
  }
}

/** Loads this connection's mappings for the given local IDs (one query). */
async function loadMappings(
  context: SyncContext,
  entityType: AccountingEntityType,
  localIds: string[],
): Promise<Map<string, AccountingExternalMapping>> {
  if (localIds.length === 0) return new Map();
  const rows = await prisma.accountingExternalMapping.findMany({
    where: {
      companyId: context.companyId,
      connectionId: context.connectionId,
      entityType,
      localId: { in: localIds },
    },
  });
  return new Map(rows.map((row) => [row.localId, row]));
}

async function createMapping(
  context: SyncContext,
  entityType: AccountingEntityType,
  localId: string,
  ref: ExternalRecordRef,
): Promise<void> {
  await prisma.accountingExternalMapping.create({
    data: {
      companyId: context.companyId,
      connectionId: context.connectionId,
      entityType,
      localId,
      externalId: ref.externalId,
      externalVersion: ref.externalVersion,
      lastSyncedAt: context.syncedAt,
    },
  });
}

async function markSynced(
  context: SyncContext,
  mapping: AccountingExternalMapping,
  ref: ExternalRecordRef,
): Promise<void> {
  await prisma.accountingExternalMapping.update({
    where: { id_companyId: { id: mapping.id, companyId: context.companyId } },
    data: {
      externalVersion: ref.externalVersion,
      lastSyncedAt: context.syncedAt,
    },
  });
}

/**
 * Adopting an external customer that another Aera customer is already linked
 * to would silently merge two people in the books. The unique index would
 * reject the insert anyway; checking first gives the owner a readable reason.
 */
async function assertExternalNotLinkedElsewhere(
  context: SyncContext,
  entityType: AccountingEntityType,
  externalId: string,
  localId: string,
): Promise<void> {
  const linked = await prisma.accountingExternalMapping.findUnique({
    where: {
      connectionId_entityType_externalId: {
        connectionId: context.connectionId,
        entityType,
        externalId,
      },
    },
    select: { localId: true },
  });
  if (linked && linked.localId !== localId) {
    throw new AccountingRecordSyncError(
      `The accounting system's customer ${externalId} with this email is already linked to a different Aera customer (${linked.localId})`,
      externalId,
    );
  }
}

function isUnchangedSinceLastSync(
  updatedAt: Date,
  mapping: Pick<AccountingExternalMapping, "lastSyncedAt">,
): boolean {
  return (
    mapping.lastSyncedAt !== null &&
    updatedAt.getTime() <= mapping.lastSyncedAt.getTime()
  );
}

function toExternalRef(
  mapping: Pick<AccountingExternalMapping, "externalId" | "externalVersion">,
): ExternalRecordRef {
  return {
    externalId: mapping.externalId,
    externalVersion: mapping.externalVersion,
  };
}

/** Message only — never the whole error object, which could carry request data. */
function describeError(error: unknown): string {
  const message =
    error instanceof Error && error.message
      ? error.message
      : "Unknown error (no message provided)";
  return message.length > MAX_ERROR_MESSAGE_LENGTH
    ? `${message.slice(0, MAX_ERROR_MESSAGE_LENGTH)}…`
    : message;
}

/** Keyset pagination by `id`, so memory and query size stay bounded. */
async function* pages<T extends { id: string }>(
  batchSize: number,
  fetchPage: (take: number, cursor: string | undefined) => Promise<T[]>,
): AsyncGenerator<T[]> {
  let cursor: string | undefined;
  for (;;) {
    const rows = await fetchPage(batchSize, cursor);
    if (rows.length === 0) return;
    yield rows;
    if (rows.length < batchSize) return;
    cursor = rows[rows.length - 1].id;
  }
}
