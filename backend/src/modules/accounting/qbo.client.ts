/**
 * Task 1.10b — QuickBooks Online client behind `AccountingProviderClient`.
 *
 * Aera -> QuickBooks only. No routes, no scheduler, and nothing here is wired
 * into app startup: `registerQboProvider` is called by the 1.10c wiring.
 *
 * TRANSPORT
 *   {apiBase}/v3/company/{realmId}/{path}?minorversion=N, Bearer token from
 *   `getValidQboAccessToken`, JSON in and out. The token is read fresh from the
 *   database row before EVERY call (not from the connection snapshot given to
 *   `createQboClient`), because Intuit rotates the refresh token and a stale
 *   snapshot would present an already-spent one. Nothing in this file logs;
 *   tokens and headers never enter an error message.
 *
 * ERRORS (the engine turns any throw into one per-record error row)
 *   QboApiFaultError    QuickBooks answered with a Fault body: carries the fault
 *                       code + message. Both `Fault`/`Error` (API) and
 *                       `fault`/`error` (gateway/auth) spellings are read.
 *   QboTransientError   network, timeout, 429, 5xx, or a body that is not the
 *                       JSON we expect (reused from qbo.oauth.ts).
 *   AccountingInvalidInputError / QboTotalMismatchError — see below.
 *
 * DISPLAY-NAME COLLISIONS. QuickBooks keeps one namespace for customers,
 * vendors and employees, so a different "John Smith" can already exist
 * (fault 6240). On create AND update we retry ONCE with " (Aera)" appended.
 * If that also collides, the fault is surfaced. (Update needs it too: a
 * customer first created as "John Smith (Aera)" would otherwise collide again
 * the next time it is renamed back to plain "John Smith".)
 *
 * STALE SYNCTOKENS. Updates send the SyncToken the engine stored. That token
 * goes stale in normal operation — creating a Payment linked to an invoice
 * bumps the invoice's SyncToken inside QuickBooks, and the engine never
 * learns the new value. So: if `externalVersion` is null we read the current
 * SyncToken first; if QuickBooks answers fault 5010 (Stale Object) we read the
 * current SyncToken and retry ONCE. Updates are sparse (Id + SyncToken +
 * the fields Aera owns).
 *
 * INVOICES
 *   - Before create, query by DocNumber. A hit for the SAME customer is
 *     adopted (updated to match Aera) instead of duplicated; this heals an
 *     invoice created in QuickBooks whose mapping row failed to save. A hit
 *     for a different customer is ignored (never adopt someone else's invoice).
 *   - Every line is a SalesItemLineDetail on the item "Aera Services"
 *     (found by name, or created on the first income account), Qty 1.
 *   - discountMinor > 0 adds a DiscountLineDetail line.
 *   - TAX. Aera's tax is authoritative. Every line (and the discount line)
 *     carries TaxCodeRef "NON" so QuickBooks has no taxable base to compute
 *     tax from, and the tax travels only as TxnTaxDetail.TotalTax. That is the
 *     whole "stop QuickBooks recalculating it" mechanism, and it is NOT proven
 *     against a real company: a US company with Automated Sales Tax may still
 *     override it. So the client VERIFIES the TotalAmt QuickBooks reports
 *     against Aera's totalMinor after every invoice write and throws
 *     QboTotalMismatchError if they differ — wrong books fail loudly instead of
 *     drifting silently. A mismatch on create leaves the QuickBooks invoice in
 *     place; the next run adopts it by DocNumber (no duplicate).
 *
 * LIMITS (documented, not handled)
 *   - Invoice currency is assumed to equal the QuickBooks home currency; no
 *     CurrencyRef is sent.
 *   - "NON" is the US tax code; other regions need `nonTaxableTaxCode`.
 *   - Payment method and deposit account are not mapped (QuickBooks puts the
 *     payment in Undeposited Funds).
 *   - A payment created in QuickBooks whose mapping row then fails to save
 *     cannot be de-duplicated (payments have no natural key in the DTO).
 */
import { z } from "zod";
import { AppError } from "../../common/errors.js";
import { prisma } from "../../db/prisma.js";
import type { AccountingConnection } from "../../generated/prisma/index.js";
import type {
  AccountingCustomerDto,
  AccountingInvoiceDto,
  AccountingPaymentDto,
  AccountingProviderClient,
  ExternalRecordRef,
} from "./accounting-provider.port.js";
import type { AccountingProviderRegistry } from "./accounting-provider.registry.js";
import { AccountingConnectionNotFoundError } from "./accounting-sync.errors.js";
import { QBO_PROVIDER, loadQboConfig } from "./qbo.config.js";
import {
  AccountingAmount,
  AccountingInvalidInputError,
  currencyExponent,
  minorToDecimalString,
  stringifyAmountBody,
} from "./accounting.money.js";
import {
  QBO_DEFAULT_TIMEOUT_MS,
  QboTransientError,
  type QboDeps,
} from "./qbo.oauth.js";
import { getValidQboAccessToken } from "./qbo.service.js";

export const QBO_MINOR_VERSION = 75;
const SERVICE_ITEM_NAME = "Aera Services";
const NAME_COLLISION_SUFFIX = " (Aera)";
const MAX_DISPLAY_NAME_LENGTH = 500;
const FAULT_DUPLICATE_NAME = "6240";
const FAULT_STALE_OBJECT = "5010";
const DEFAULT_NON_TAXABLE_CODE = "NON";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** QuickBooks answered with a Fault body. Message is the provider's text only. */
export class QboApiFaultError extends AppError {
  constructor(
    public readonly faultCodes: string[],
    public readonly faultMessage: string,
    public readonly faultDetail: string | null,
    public readonly httpStatus: number,
  ) {
    const code = faultCodes[0] ?? "UNKNOWN";
    const detail = faultDetail ? `: ${faultDetail}` : "";
    super(
      "ACCOUNTING_PROVIDER_REJECTED",
      `QuickBooks rejected the request (code ${code}): ${faultMessage}${detail}`.slice(
        0,
        600,
      ),
      502,
    );
    this.name = "QboApiFaultError";
  }

  get faultCode(): string {
    return this.faultCodes[0] ?? "UNKNOWN";
  }

  hasCode(code: string): boolean {
    return this.faultCodes.includes(code);
  }
}

/** QuickBooks stored a different invoice total than Aera sent. */
export class QboTotalMismatchError extends AppError {
  constructor(invoiceNumber: string, expected: string, recorded: string) {
    super(
      "ACCOUNTING_TOTAL_MISMATCH",
      `QuickBooks recorded a total of ${recorded} for invoice ${invoiceNumber} instead of ${expected}. Check the sales-tax settings in QuickBooks.`,
      502,
    );
    this.name = "QboTotalMismatchError";
  }
}

// ---------------------------------------------------------------------------
// Deps
// ---------------------------------------------------------------------------

export interface QboClientDeps extends QboDeps {
  /** Overrides the base URL derived from QBO_ENVIRONMENT. */
  apiBaseUrl?: string;
  minorVersion?: number;
  /** Replaces the database-backed token source (tests). */
  getAccessToken?: () => Promise<string>;
  /** TaxCodeRef for lines; "NON" is the US non-taxable code. */
  nonTaxableTaxCode?: string;
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

/** Escapes a value for a single-quoted QuickBooks query literal. */
export function escapeQboQueryLiteral(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function extractFault(
  body: unknown,
): { codes: string[]; message: string; detail: string | null } | null {
  if (!isRecord(body)) return null;
  const fault = body.Fault ?? body.fault;
  if (!isRecord(fault)) return null;
  const rawErrors = fault.Error ?? fault.error;
  const errors = Array.isArray(rawErrors) ? rawErrors.filter(isRecord) : [];
  const codes = errors
    .map((entry) => entry.code ?? entry.Code)
    .filter((code) => typeof code === "string" || typeof code === "number")
    .map(String);
  const first = errors[0] ?? {};
  return {
    codes,
    message:
      text(first.Message) ??
      text(first.message) ??
      "QuickBooks reported an error",
    detail: text(first.Detail) ?? text(first.detail),
  };
}

function compareIds(a: string, b: string): number {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    const left = BigInt(a);
    const right = BigInt(b);
    return left < right ? -1 : left > right ? 1 : 0;
  }
  return a.localeCompare(b);
}

const entitySchema = z
  .object({ Id: z.string().min(1), SyncToken: z.string() })
  .passthrough();
type QboEntity = z.infer<typeof entitySchema>;

function parseEntity(raw: unknown): QboEntity {
  const parsed = entitySchema.safeParse(raw);
  if (!parsed.success) throw new QboTransientError("bad_response");
  return parsed.data;
}

function toRef(entity: QboEntity): ExternalRecordRef {
  return { externalId: entity.Id, externalVersion: entity.SyncToken };
}

function withCollisionSuffix(name: string): string {
  const room = MAX_DISPLAY_NAME_LENGTH - NAME_COLLISION_SUFFIX.length;
  return `${name.slice(0, room)}${NAME_COLLISION_SUFFIX}`;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

interface ServiceItemRef {
  id: string;
  name: string;
}

export function createQboClient(
  connection: AccountingConnection,
  deps: QboClientDeps = {},
): AccountingProviderClient {
  if (connection.provider !== QBO_PROVIDER) {
    throw new Error("createQboClient requires a QuickBooks connection");
  }
  const realmId = connection.externalCompanyId;
  if (!realmId) {
    throw new AccountingInvalidInputError(
      "This QuickBooks connection has no company ID. Reconnect QuickBooks.",
    );
  }
  const baseUrl = (
    deps.apiBaseUrl ?? (deps.config ?? loadQboConfig()).apiBaseUrl
  ).replace(/\/+$/, "");
  const minorVersion = deps.minorVersion ?? QBO_MINOR_VERSION;
  const nonTaxableCode = deps.nonTaxableTaxCode ?? DEFAULT_NON_TAXABLE_CODE;

  const getAccessToken =
    deps.getAccessToken ??
    (async () => {
      // Always the CURRENT row: tokens rotate, a snapshot goes stale.
      const latest = await prisma.accountingConnection.findFirst({
        where: { id: connection.id, companyId: connection.companyId },
      });
      if (!latest) throw new AccountingConnectionNotFoundError(connection.id);
      return getValidQboAccessToken(latest, deps);
    });

  // ----------------------------------------------------------- transport

  async function send(
    method: "GET" | "POST",
    path: string,
    options: { query?: Record<string, string>; body?: unknown } = {},
  ): Promise<unknown> {
    const url = new URL(
      `${baseUrl}/v3/company/${encodeURIComponent(realmId as string)}${path}`,
    );
    url.searchParams.set("minorversion", String(minorVersion));
    for (const [key, value] of Object.entries(options.query ?? {})) {
      url.searchParams.set(key, value);
    }

    const token = await getAccessToken();
    const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    let response: Response;
    try {
      response = await fetchImpl(url.toString(), {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
        },
        ...(method === "POST"
          ? { body: stringifyAmountBody(options.body) }
          : {}),
        signal: AbortSignal.timeout(deps.timeoutMs ?? QBO_DEFAULT_TIMEOUT_MS),
        // Never follow a redirect with the bearer token attached.
        redirect: "error",
      });
    } catch {
      throw new QboTransientError("network");
    }

    if (response.status === 429) {
      await discard(response);
      throw new QboTransientError("rate_limited");
    }
    if (response.status >= 500) {
      await discard(response);
      throw new QboTransientError("server_error");
    }

    let json: unknown;
    try {
      json = JSON.parse(await response.text());
    } catch {
      throw new QboTransientError("bad_response");
    }

    const fault = extractFault(json);
    if (fault) {
      throw new QboApiFaultError(
        fault.codes,
        fault.message,
        fault.detail,
        response.status,
      );
    }
    if (!response.ok) throw new QboTransientError("unexpected_status");
    return json;
  }

  async function discard(response: Response): Promise<void> {
    try {
      await response.body?.cancel();
    } catch {
      // The body is not needed.
    }
  }

  async function query(entity: string, statement: string): Promise<unknown[]> {
    const json = await send("GET", "/query", { query: { query: statement } });
    const result = isRecord(json) ? json.QueryResponse : undefined;
    if (!isRecord(result)) throw new QboTransientError("bad_response");
    const rows = result[entity];
    if (rows === undefined) return [];
    if (!Array.isArray(rows)) throw new QboTransientError("bad_response");
    return rows;
  }

  async function post(
    endpoint: string,
    key: string,
    body: unknown,
  ): Promise<QboEntity> {
    const json = await send("POST", `/${endpoint}`, { body });
    return parseEntity(isRecord(json) ? json[key] : undefined);
  }

  async function readSyncToken(
    endpoint: string,
    key: string,
    id: string,
  ): Promise<string> {
    const json = await send("GET", `/${endpoint}/${encodeURIComponent(id)}`);
    return parseEntity(isRecord(json) ? json[key] : undefined).SyncToken;
  }

  /** Sparse update with the stale-SyncToken handling described in the header. */
  async function updateEntity(
    endpoint: string,
    key: string,
    existing: ExternalRecordRef,
    fields: Record<string, unknown>,
  ): Promise<QboEntity> {
    const attempt = (syncToken: string) =>
      post(endpoint, key, {
        sparse: true,
        Id: existing.externalId,
        SyncToken: syncToken,
        ...fields,
      });

    const first =
      existing.externalVersion ??
      (await readSyncToken(endpoint, key, existing.externalId));
    try {
      return await attempt(first);
    } catch (error) {
      if (
        !(error instanceof QboApiFaultError) ||
        !error.hasCode(FAULT_STALE_OBJECT)
      ) {
        throw error;
      }
      return attempt(await readSyncToken(endpoint, key, existing.externalId));
    }
  }

  async function withNameCollisionRetry<T>(
    name: string,
    run: (displayName: string) => Promise<T>,
  ): Promise<T> {
    try {
      return await run(name.slice(0, MAX_DISPLAY_NAME_LENGTH));
    } catch (error) {
      if (
        error instanceof QboApiFaultError &&
        error.hasCode(FAULT_DUPLICATE_NAME)
      ) {
        return run(withCollisionSuffix(name));
      }
      throw error;
    }
  }

  // ------------------------------------------------------------ customers

  function customerFields(
    customer: AccountingCustomerDto,
    displayName: string,
  ): Record<string, unknown> {
    return {
      DisplayName: displayName,
      ...(customer.email
        ? { PrimaryEmailAddr: { Address: customer.email } }
        : {}),
      ...(customer.phone
        ? { PrimaryPhone: { FreeFormNumber: customer.phone } }
        : {}),
    };
  }

  async function findCustomerByEmail(
    email: string,
  ): Promise<ExternalRecordRef | null> {
    const rows = await query(
      "Customer",
      `select * from Customer where PrimaryEmailAddr = '${escapeQboQueryLiteral(email)}'`,
    );
    const wanted = email.trim().toLowerCase();
    const matches = rows
      .map(parseEntity)
      .filter((row) => {
        const address = isRecord(row.PrimaryEmailAddr)
          ? row.PrimaryEmailAddr.Address
          : undefined;
        return (
          typeof address === "string" && address.trim().toLowerCase() === wanted
        );
      })
      .sort((a, b) => compareIds(a.Id, b.Id));
    return matches[0] ? toRef(matches[0]) : null;
  }

  async function createCustomer(
    customer: AccountingCustomerDto,
  ): Promise<ExternalRecordRef> {
    return withNameCollisionRetry(customer.name, async (displayName) =>
      toRef(
        await post(
          "customer",
          "Customer",
          customerFields(customer, displayName),
        ),
      ),
    );
  }

  async function updateCustomer(
    existing: ExternalRecordRef,
    customer: AccountingCustomerDto,
  ): Promise<ExternalRecordRef> {
    return withNameCollisionRetry(customer.name, async (displayName) =>
      toRef(
        await updateEntity(
          "customer",
          "Customer",
          existing,
          customerFields(customer, displayName),
        ),
      ),
    );
  }

  // ------------------------------------------------------------- invoices

  let serviceItem: Promise<ServiceItemRef> | null = null;

  /** Per-instance cache; a failure is not cached so the next call retries. */
  function getServiceItem(): Promise<ServiceItemRef> {
    serviceItem ??= resolveServiceItem().catch((error: unknown) => {
      serviceItem = null;
      throw error;
    });
    return serviceItem;
  }

  async function resolveServiceItem(): Promise<ServiceItemRef> {
    const items = (
      await query(
        "Item",
        `select * from Item where Name = '${escapeQboQueryLiteral(SERVICE_ITEM_NAME)}'`,
      )
    )
      .map(parseEntity)
      .sort((a, b) => compareIds(a.Id, b.Id));
    if (items[0]) return { id: items[0].Id, name: SERVICE_ITEM_NAME };

    const accounts = (
      await query(
        "Account",
        "select * from Account where AccountType = 'Income'",
      )
    )
      .map(parseEntity)
      .sort((a, b) => compareIds(a.Id, b.Id));
    if (!accounts[0]) {
      throw new AccountingInvalidInputError(
        "QuickBooks has no income account to attach the Aera Services item to",
      );
    }
    const created = await post("item", "Item", {
      Name: SERVICE_ITEM_NAME,
      Type: "Service",
      IncomeAccountRef: { value: accounts[0].Id },
    });
    return { id: created.Id, name: SERVICE_ITEM_NAME };
  }

  /**
   * Pure checks, run BEFORE any network call: every amount is a valid minor
   * string, there is at least one line, and lines - discount + tax equals the
   * total Aera sent.
   */
  function validateInvoice(invoice: AccountingInvoiceDto): void {
    if (invoice.lines.length === 0) {
      throw new AccountingInvalidInputError(
        `Invoice ${invoice.invoiceNumber} has no line items, which QuickBooks requires`,
      );
    }
    const exponent = currencyExponent(invoice.currency);
    minorToDecimalString(invoice.totalMinor, exponent);
    minorToDecimalString(invoice.discountMinor, exponent);
    minorToDecimalString(invoice.taxMinor, exponent);
    const linesTotal = invoice.lines.reduce((sum, line) => {
      minorToDecimalString(line.amountMinor, exponent);
      return sum + BigInt(line.amountMinor);
    }, 0n);
    if (
      linesTotal - BigInt(invoice.discountMinor) + BigInt(invoice.taxMinor) !==
      BigInt(invoice.totalMinor)
    ) {
      throw new AccountingInvalidInputError(
        `Invoice ${invoice.invoiceNumber}: lines, discount and tax do not add up to the total`,
      );
    }
  }

  /** Assumes {@link validateInvoice} has already passed. */
  function invoiceFields(
    invoice: AccountingInvoiceDto,
    item: ServiceItemRef,
    includeZeroTax: boolean,
  ): Record<string, unknown> {
    const exponent = currencyExponent(invoice.currency);
    const amount = (minor: string) =>
      AccountingAmount.fromMinor(minor, exponent);
    const discount = BigInt(invoice.discountMinor);
    const tax = BigInt(invoice.taxMinor);

    const taxCodeRef = { value: nonTaxableCode };
    const lines: unknown[] = invoice.lines.map((line) => ({
      DetailType: "SalesItemLineDetail",
      Amount: amount(line.amountMinor),
      Description: line.description,
      SalesItemLineDetail: {
        ItemRef: { value: item.id, name: item.name },
        Qty: 1,
        UnitPrice: amount(line.amountMinor),
        TaxCodeRef: taxCodeRef,
      },
    }));
    if (discount > 0n) {
      lines.push({
        DetailType: "DiscountLineDetail",
        Amount: amount(invoice.discountMinor),
        DiscountLineDetail: { PercentBased: false, TaxCodeRef: taxCodeRef },
      });
    }

    return {
      DocNumber: invoice.invoiceNumber,
      TxnDate: invoice.issueDate,
      ...(invoice.dueDate ? { DueDate: invoice.dueDate } : {}),
      CustomerRef: { value: invoice.customerExternalId },
      Line: lines,
      ...(tax > 0n || includeZeroTax
        ? { TxnTaxDetail: { TotalTax: amount(invoice.taxMinor) } }
        : {}),
    };
  }

  /** Throws unless QuickBooks stored exactly the total Aera sent. */
  function verifyInvoiceTotal(
    entity: QboEntity,
    invoice: AccountingInvoiceDto,
  ): void {
    const exponent = currencyExponent(invoice.currency);
    // Above 2^53 minor units the JSON number QuickBooks echoes back is itself
    // a rounded float, so a comparison would be meaningless.
    if (BigInt(invoice.totalMinor) > BigInt(Number.MAX_SAFE_INTEGER)) return;
    if (typeof entity.TotalAmt !== "number") {
      throw new QboTransientError("bad_response");
    }
    const recorded = entity.TotalAmt.toFixed(exponent);
    const expected = minorToDecimalString(invoice.totalMinor, exponent);
    if (recorded !== expected) {
      throw new QboTotalMismatchError(
        invoice.invoiceNumber,
        expected,
        recorded,
      );
    }
  }

  async function findInvoiceByDocNumber(
    invoice: AccountingInvoiceDto,
  ): Promise<ExternalRecordRef | null> {
    const rows = await query(
      "Invoice",
      `select * from Invoice where DocNumber = '${escapeQboQueryLiteral(invoice.invoiceNumber)}'`,
    );
    const matches = rows
      .map(parseEntity)
      .filter(
        (row) =>
          isRecord(row.CustomerRef) &&
          row.CustomerRef.value === invoice.customerExternalId,
      )
      .sort((a, b) => compareIds(a.Id, b.Id));
    return matches[0] ? toRef(matches[0]) : null;
  }

  async function updateInvoice(
    existing: ExternalRecordRef,
    invoice: AccountingInvoiceDto,
  ): Promise<ExternalRecordRef> {
    validateInvoice(invoice);
    const item = await getServiceItem();
    const entity = await updateEntity(
      "invoice",
      "Invoice",
      existing,
      invoiceFields(invoice, item, true),
    );
    verifyInvoiceTotal(entity, invoice);
    return toRef(entity);
  }

  async function createInvoice(
    invoice: AccountingInvoiceDto,
  ): Promise<ExternalRecordRef> {
    validateInvoice(invoice);
    const orphan = await findInvoiceByDocNumber(invoice);
    if (orphan) return updateInvoice(orphan, invoice);

    const item = await getServiceItem();
    const entity = await post(
      "invoice",
      "Invoice",
      invoiceFields(invoice, item, false),
    );
    verifyInvoiceTotal(entity, invoice);
    return toRef(entity);
  }

  // ------------------------------------------------------------- payments

  async function createPayment(
    payment: AccountingPaymentDto,
  ): Promise<ExternalRecordRef> {
    const exponent = currencyExponent(payment.currency);
    const amount = AccountingAmount.fromMinor(payment.amountMinor, exponent);
    const entity = await post("payment", "Payment", {
      CustomerRef: { value: payment.customerExternalId },
      TotalAmt: amount,
      TxnDate: payment.date,
      Line: [
        {
          Amount: amount,
          LinkedTxn: [{ TxnId: payment.invoiceExternalId, TxnType: "Invoice" }],
        },
      ],
    });
    return toRef(entity);
  }

  return {
    findCustomerByEmail,
    createCustomer,
    updateCustomer,
    createInvoice,
    updateInvoice,
    createPayment,
  };
}

/** Production wiring helper (called by the 1.10c task, not at app startup yet). */
export function registerQboProvider(
  registry: AccountingProviderRegistry,
  deps: QboClientDeps = {},
): void {
  registry.register(QBO_PROVIDER, (connection) =>
    createQboClient(connection, deps),
  );
}
