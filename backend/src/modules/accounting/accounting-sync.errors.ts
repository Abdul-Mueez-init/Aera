import { AppError } from "../../common/errors.js";

/**
 * Typed refusals thrown by `runAccountingSync` BEFORE a run row exists. They
 * extend AppError so a future route (not part of 1.9) renders them with the
 * right status without extra mapping. Per-record and engine-level failures are
 * NOT thrown — they are recorded on the run (see accounting-sync.engine.ts).
 */

export class AccountingConnectionNotFoundError extends AppError {
  constructor(connectionId: string) {
    super(
      "ACCOUNTING_CONNECTION_NOT_FOUND",
      `Accounting connection ${connectionId} was not found`,
      404,
    );
    this.name = "AccountingConnectionNotFoundError";
  }
}

/** The connection exists but is DISCONNECTED or in ERROR, so nothing may be sent. */
export class AccountingConnectionNotConnectedError extends AppError {
  constructor(
    connectionId: string,
    public readonly connectionStatus: string,
  ) {
    super(
      "ACCOUNTING_CONNECTION_NOT_CONNECTED",
      `Accounting connection ${connectionId} is ${connectionStatus}; only a CONNECTED connection can sync`,
      409,
    );
    this.name = "AccountingConnectionNotConnectedError";
  }
}

/** A cancelled company is read-only: nothing is sent to its accounting system. */
export class AccountingCompanyCancelledError extends AppError {
  constructor() {
    super(
      "COMPANY_CANCELLED",
      "This company's account is cancelled, so accounting sync is turned off",
      403,
    );
    this.name = "AccountingCompanyCancelledError";
  }
}

/**
 * Another run for the same connection is still RUNNING. `runningRunId` is also
 * sent to the client as `data.runningRunId` (AppError's structured payload), so
 * a caller can poll that run instead of parsing the message. Safe to expose:
 * the run belongs to the caller's own connection.
 */
export class AccountingSyncRunInProgressError extends AppError {
  constructor(
    connectionId: string,
    public readonly runningRunId: string,
  ) {
    super(
      "ACCOUNTING_SYNC_RUN_IN_PROGRESS",
      `Accounting connection ${connectionId} already has a sync run in progress (${runningRunId})`,
      409,
      { runningRunId },
    );
    this.name = "AccountingSyncRunInProgressError";
  }
}

/**
 * The company has no connection for the requested provider (the manual-sync
 * route looks a connection up by company + provider; the caller never supplies
 * a connection ID). Same code as AccountingConnectionNotFoundError, which is
 * the by-ID variant used inside the engine.
 */
export class AccountingProviderConnectionNotFoundError extends AppError {
  constructor() {
    super(
      "ACCOUNTING_CONNECTION_NOT_FOUND",
      "No accounting connection exists for this provider. Connect it first.",
      404,
    );
    this.name = "AccountingProviderConnectionNotFoundError";
  }
}

/** The run does not exist in the caller's company (or never existed). */
export class AccountingSyncRunNotFoundError extends AppError {
  constructor() {
    super("ACCOUNTING_SYNC_RUN_NOT_FOUND", "Sync run was not found", 404);
    this.name = "AccountingSyncRunNotFoundError";
  }
}

/** No client implementation has been registered for the connection's provider. */
export class AccountingProviderNotRegisteredError extends AppError {
  constructor(provider: string) {
    super(
      "ACCOUNTING_PROVIDER_NOT_REGISTERED",
      `No accounting provider client is registered for ${provider}`,
      501,
    );
    this.name = "AccountingProviderNotRegisteredError";
  }
}

/**
 * One record could not be synced. Thrown inside the engine's per-record
 * try/catch only; carries the external ID when it is known so the error row
 * can point at the external record involved.
 */
export class AccountingRecordSyncError extends Error {
  constructor(
    message: string,
    public readonly externalId?: string,
  ) {
    super(message);
    this.name = "AccountingRecordSyncError";
  }
}
