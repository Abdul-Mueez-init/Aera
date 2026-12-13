/**
 * Task 1.10c — owner-facing sync operations: trigger a run, list runs, read one.
 *
 * Tenant scoping: every query here filters by the authenticated company's ID.
 * The caller never supplies a connection ID — a manual sync looks the
 * connection up by (companyId, provider) — so a run or connection of another
 * company can neither be started nor read. Cross-company run IDs answer 404.
 *
 * The run summary deliberately exposes only counts, status, timestamps and the
 * engine's own error text. No token column is ever selected.
 */
import { prisma } from "../../db/prisma.js";
import type {
  AccountingProvider,
  Prisma,
} from "../../generated/prisma/index.js";
import { runAccountingSync } from "./accounting-sync.engine.js";
import {
  AccountingProviderConnectionNotFoundError,
  AccountingSyncRunNotFoundError,
} from "./accounting-sync.errors.js";

/** Cap on error rows returned inline with one run (a run may have thousands). */
export const MAX_ERRORS_IN_RUN_DETAIL = 200;

const RUN_SUMMARY_SELECT = {
  id: true,
  trigger: true,
  status: true,
  createdCount: true,
  updatedCount: true,
  skippedCount: true,
  failedCount: true,
  errorSummary: true,
  startedAt: true,
  finishedAt: true,
  connection: { select: { provider: true } },
} as const;

type RunSummaryRow = Prisma.AccountingSyncRunGetPayload<{
  select: typeof RUN_SUMMARY_SELECT;
}>;

function presentRun(row: RunSummaryRow) {
  return {
    id: row.id,
    provider: row.connection.provider,
    trigger: row.trigger,
    status: row.status,
    createdCount: row.createdCount,
    updatedCount: row.updatedCount,
    skippedCount: row.skippedCount,
    failedCount: row.failedCount,
    errorSummary: row.errorSummary,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  };
}

/**
 * Runs one MANUAL sync for the company's connection to `provider` and returns
 * the finished run.
 *
 * Preconditions: `companyId` comes from the verified access token.
 * Refusals (nothing is written): no connection for the provider -> 404; the
 * connection is not CONNECTED -> 409; a run is already RUNNING -> 409 carrying
 * `runningRunId`. The last two are decided by the engine under its per-
 * connection advisory lock, which is the single authority for them.
 * A run that starts always ends as a persisted row; a FAILED or PARTIAL run is
 * returned normally (the HTTP call succeeded; the run's own status says how
 * the sync went).
 *
 * SYNCHRONOUS ON PURPOSE. A small shop's sync takes seconds, so the request
 * simply waits. Async upgrade path, when shops outgrow that: split the engine's
 * `startRun` from its execution, answer 202 with the RUNNING run, execute in
 * the background, and let the client poll GET /sync-runs/:id (which already
 * exists). The in-progress refusal and the run rows need no change for that.
 */
export async function triggerManualSync(
  companyId: string,
  provider: AccountingProvider,
) {
  const connection = await prisma.accountingConnection.findUnique({
    where: { companyId_provider: { companyId, provider } },
    select: { id: true },
  });
  if (!connection) throw new AccountingProviderConnectionNotFoundError();

  const result = await runAccountingSync(connection.id, "MANUAL");

  // Read the persisted row back so the response is exactly what GET returns.
  const run = await prisma.accountingSyncRun.findFirstOrThrow({
    where: { id: result.runId, companyId },
    select: RUN_SUMMARY_SELECT,
  });
  return presentRun(run);
}

/** Newest runs first; same `{ items, meta }` contract as the other list endpoints. */
export async function listSyncRuns(
  companyId: string,
  page: number,
  pageSize: number,
) {
  const where = { companyId };
  const [rows, total] = await prisma.$transaction([
    prisma.accountingSyncRun.findMany({
      where,
      // id breaks ties so pages never repeat or skip a run.
      orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: RUN_SUMMARY_SELECT,
    }),
    prisma.accountingSyncRun.count({ where }),
  ]);
  return {
    items: rows.map(presentRun),
    meta: { page, pageSize, total, pageCount: Math.ceil(total / pageSize) },
  };
}

/**
 * One run plus its per-record error rows (oldest first, at most
 * MAX_ERRORS_IN_RUN_DETAIL; `errorsTruncated` says whether more exist).
 */
export async function getSyncRun(companyId: string, runId: string) {
  const row = await prisma.accountingSyncRun.findFirst({
    where: { id: runId, companyId },
    select: {
      ...RUN_SUMMARY_SELECT,
      errors: {
        where: { companyId },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        // One extra row, only to learn whether the list was cut.
        take: MAX_ERRORS_IN_RUN_DETAIL + 1,
        select: {
          id: true,
          entityType: true,
          localId: true,
          externalId: true,
          message: true,
          createdAt: true,
        },
      },
    },
  });
  if (!row) throw new AccountingSyncRunNotFoundError();

  const { errors, ...summary } = row;
  return {
    ...presentRun(summary),
    errors: errors.slice(0, MAX_ERRORS_IN_RUN_DETAIL),
    errorsTruncated: errors.length > MAX_ERRORS_IN_RUN_DETAIL,
  };
}
