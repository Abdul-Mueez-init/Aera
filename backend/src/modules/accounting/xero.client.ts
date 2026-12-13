/**
 * Task 1.11b — Xero client behind `AccountingProviderClient`.
 *
 * Aera -> Xero only. No routes, no scheduler. `registerXeroProvider` is called
 * from accounting.bootstrap.ts next to the QuickBooks adapter.
 *
 * TRANSPORT
 *   https://api.xero.com/api.xro/2.0/{path}, headers `Authorization: Bearer`,
 *   `Xero-tenant-id`, `Accept: application/json` (+ JSON content type on
 *   writes). Token AND tenant come from `getValidXeroAccessToken` before EVERY
 *   call, read from the current database row rather than the connection
 *   snapshot given to `createXeroClient`: Xero rotates the refresh token on
 *   every use, so a stale snapshot would present an already-spent one (the same
 *   lesson as the QBO client). Nothing in this file logs; tokens and headers
 *   never enter an error message.
 *
 * ERRORS (the engine turns any throw into one per-record error row)
 *   XeroApiFaultError                 Xero refused the request: carries the
 *                                     validation / API message text only.
 *   AccountingReconnectRequiredError  HTTP 401 / 403: the token was valid when
 *                                     we got it but Xero no longer honours it
 *                                     (app removed in Xero, scopes changed).
 *   XeroTransientError                network, timeout, 429, 5xx, or a body
 *                                     that is not the JSON we expect (reused
 *                                     from xero.oauth.ts). 429 is NOT retried
 *                                     here: the engine records it per record
 *                                     and the next run tries again (V1).
 *   AccountingInvalidInputError / XeroTotalMismatchError — see below.
 *
 * NO OPTIMISTIC CONCURRENCY. Unlike QuickBooks' SyncToken, Xero updates need no
 * version, so there is no stale-object handling. `externalVersion` is Xero's
 * `UpdatedDateUTC` string exactly as returned (informational; never sent back).
 *
 * CONTACTS. Xero requires contact names to be unique across ACTIVE contacts and
 * answers a duplicate with HTTP 400 ValidationException whose message says the
 * name "is already assigned to another contact" (there is no numeric code to
 * key on, so the client matches that text; see DUPLICATE_CONTACT_NAME). On
 * create AND update we retry ONCE with " (Aera)" appended, mirroring QBO. The
 * message text is NOT proven against a real organisation: if Xero words it
 * differently the first fault is simply surfaced (no retry, no corruption).
 *
 * `findCustomerByEmail` uses `where=EmailAddress=="..."`. Xero documents no
 * escape sequence for a double quote inside a `where` string, and this client
 * does not invent one: an email containing `"`, `\` or a control character is
 * treated as "no match" without a network call (worst case: a duplicate
 * contact, never a malformed or injected filter). The same rule applies to the
 * invoice-number dedupe query below.
 *
 * INVOICES
 *   - Before create, query `where=InvoiceNumber=="..."`. A hit that is an
 *     ACCREC invoice for the SAME contact is adopted (updated to match Aera);
 *     this heals an invoice created in Xero whose mapping row failed to save.
 *     Anything else is ignored (never adopt someone else's invoice). Xero also
 *     enforces unique ACCREC invoice numbers, so a skipped dedupe cannot
 *     silently duplicate.
 *   - Every line: Quantity 1, UnitAmount = Aera's line total, the organisation's
 *     revenue account, TaxType "NONE", LineAmountTypes Exclusive. The revenue
 *     account is the ACTIVE `REVENUE` account with the lowest code
 *     (`GET /Accounts?where=Type=="REVENUE"`), fetched once per client instance
 *     (a failed lookup is not cached). No such account -> invalid-input error.
 *   - DISCOUNT. Xero has no fixed-amount invoice-level discount (its
 *     per-line DiscountRate / DiscountAmount would force Aera's single amount
 *     to be allocated across lines). Aera's discount is therefore ONE extra
 *     line, "Discount", with a negative UnitAmount on the same revenue account,
 *     so the revenue lines keep Aera's own amounts and the discount lowers
 *     revenue exactly as a sales discount should.
 *   - TAX. Every line carries TaxType "NONE", so Xero computes no tax itself;
 *     Aera's tax is authoritative and travels as ONE extra line, "Tax", on the
 *     same revenue account. The total therefore matches Aera exactly and no
 *     Xero tax rate has to be configured or guessed. KNOWN ACCOUNTING LIMIT:
 *     in Xero's books that amount is booked as revenue, not as a sales-tax
 *     liability, and Xero's tax reports will not see it. Mapping to a Xero tax
 *     rate/account needs an owner decision and a per-company setting; it is out
 *     of scope for 1.11b. (A per-line TaxAmount override was rejected: it needs
 *     a rate-bearing TaxType, i.e. region-specific TaxRates lookups, and Xero
 *     has no tax account for TaxType "NONE" to post an override to.)
 *   - TOTAL GUARD. After every invoice write the `Total` Xero reports is
 *     compared with Aera's totalMinor; a difference throws
 *     XeroTotalMismatchError (skipped above 2^53, where the echoed JSON number
 *     is itself a rounded float). A mismatch on create leaves the Xero invoice
 *     in place; the next run adopts it by InvoiceNumber (no duplicate).
 *
 * PAYMENTS. `PUT /Payments` (Xero's documented create verb for payments; the
 * brief said POST, see the 1.11b report) with the invoice, a BANK account
 * `Code` and the amount. The bank account is the ACTIVE BANK account with the
 * lowest code whose currency matches the payment's (accounts that report no
 * currency are accepted), fetched once per client instance. The DTO's
 * `customerExternalId` and `method` are not used: Xero takes the contact from
 * the invoice and has no per-payment method field.
 *
 * LIMITS (documented, not handled)
 *   - Xero refuses to change the lines of an invoice that already has a
 *     payment applied, so a late update of a paid invoice fails per record.
 *   - UnitAmount precision is Xero's default (2 dp). A currency with more
 *     decimals (e.g. KWD) will trip the total guard rather than drift.
 *   - A payment created in Xero whose mapping row then fails to save cannot be
 *     de-duplicated (payments have no natural key in the DTO).
 */
import { AppError } from "../../common/errors.js";
import { prisma } from "../../db/prisma.js";
import type { AccountingConnection } from "../../generated/prisma/index.js";
import {
  AccountingAmount,
  AccountingInvalidInputError,
  currencyExponent,
  minorToDecimalString,
  stringifyAmountBody,
} from "./accounting.money.js";
import type {
  AccountingCustomerDto,
  AccountingInvoiceDto,
  AccountingPaymentDto,
  AccountingProviderClient,
  ExternalRecordRef,
} from "./accounting-provider.port.js";
import type { AccountingProviderRegistry } from "./accounting-provider.registry.js";
import { AccountingConnectionNotFoundError } from "./accounting-sync.errors.js";
import { AccountingReconnectRequiredError } from "./qbo.service.js";
import { XERO_PROVIDER, XERO_PROVIDER_LABEL } from "./xero.config.js";
import {
  XERO_DEFAULT_TIMEOUT_MS,
  XeroTransientError,
  type XeroDeps,
} from "./xero.oauth.js";
import {
  getValidXeroAccessToken,
  type XeroAccessGrant,
} from "./xero.service.js";

export const XERO_API_BASE_URL = "https://api.xero.com/api.xro/2.0";

const NAME_COLLISION_SUFFIX = " (Aera)";
const MAX_CONTACT_NAME_LENGTH = 255;
const MAX_PHONE_LENGTH = 50;
const MAX_REPORTED_MESSAGES = 5;
const DISCOUNT_LINE_DESCRIPTION = "Discount";
const TAX_LINE_DESCRIPTION = "Tax";
/** Xero's wording for a duplicate active contact name (unverified live). */
const DUPLICATE_CONTACT_NAME =
  /already assigned to another contact|contact name must be unique/i;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Xero refused the request. The message is Xero's own text, never a token. */
export class XeroApiFaultError extends AppError {
  constructor(
    public readonly faultMessages: string[],
    public readonly httpStatus: number,
  ) {
    const detail =
      faultMessages.length > 0 ? faultMessages.join("; ") : "no detail given";
    super(
      "ACCOUNTING_PROVIDER_REJECTED",
      `Xero rejected the request (HTTP ${httpStatus}): ${detail}`.slice(0, 600),
      502,
    );
    this.name = "XeroApiFaultError";
  }

  matches(pattern: RegExp): boolean {
    return this.faultMessages.some((message) => pattern.test(message));
  }
}

/** Xero stored a different invoice total than Aera sent. */
export class XeroTotalMismatchError extends AppError {
  constructor(invoiceNumber: string, expected: string, recorded: string) {
    super(
      "ACCOUNTING_TOTAL_MISMATCH",
      `Xero recorded a total of ${recorded} for invoice ${invoiceNumber} instead of ${expected}. Check the tax and currency settings in Xero.`,
      502,
    );
    this.name = "XeroTotalMismatchError";
  }
}

// ---------------------------------------------------------------------------
// Deps
// ---------------------------------------------------------------------------

export interface XeroClientDeps extends XeroDeps {
  /** Overrides {@link XERO_API_BASE_URL} (tests). */
  apiBaseUrl?: string;
  /** Replaces the database-backed token + tenant source (tests). */
  getAccessGrant?: () => Promise<XeroAccessGrant>;
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

/**
 * `"value"` for a Xero `where` clause, or null when the value cannot be
 * quoted safely (it contains `"`, `\` or a control character). See the header:
 * Xero documents no escape sequence, so none is invented.
 */
export function xeroWhereLiteral(value: string): string | null {
  if (/["\\\u0000-\u001f\u007f]/.test(value)) return null;
  return `"${value}"`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function validationMessages(container: unknown): string[] {
  if (!isRecord(container) || !Array.isArray(container.ValidationErrors)) {
    return [];
  }
  return container.ValidationErrors.filter(isRecord)
    .map((entry) => text(entry.Message))
    .filter((message): message is string => message !== null);
}

/**
 * Reads the message text out of Xero's error shapes:
 *   ValidationException  { Elements: [{ ValidationErrors: [{ Message }] }] }
 *   ApiException         { Type, Message }
 *   problem-details      { Title, Detail }
 * Element-level validation messages win over the generic top-level
 * "A validation exception occurred".
 */
function extractFaultMessages(body: unknown): string[] {
  if (!isRecord(body)) return [];
  const elements = Array.isArray(body.Elements) ? body.Elements : [];
  const specific = elements.flatMap(validationMessages);
  const generic = text(body.Message) ?? text(body.Detail) ?? text(body.Title);
  const messages = specific.length > 0 ? specific : generic ? [generic] : [];
  return [...new Set(messages)].slice(0, MAX_REPORTED_MESSAGES);
}

function compareCodes(a: string, b: string): number {
  return a.localeCompare(b, "en", { numeric: true });
}

interface XeroEntity {
  id: string;
  version: string | null;
  raw: Record<string, unknown>;
}

function parseEntity(raw: unknown, idKey: string): XeroEntity {
  if (!isRecord(raw)) throw new XeroTransientError("bad_response");
  const id = text(raw[idKey]);
  if (!id) throw new XeroTransientError("bad_response");
  return { id, version: text(raw.UpdatedDateUTC), raw };
}

function toRef(entity: XeroEntity): ExternalRecordRef {
  return { externalId: entity.id, externalVersion: entity.version };
}

function withCollisionSuffix(name: string): string {
  const room = MAX_CONTACT_NAME_LENGTH - NAME_COLLISION_SUFFIX.length;
  return `${name.slice(0, room)}${NAME_COLLISION_SUFFIX}`;
}

interface AccountRow {
  code: string;
  currency: string | null;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export function createXeroClient(
  connection: AccountingConnection,
  deps: XeroClientDeps = {},
): AccountingProviderClient {
  if (connection.provider !== XERO_PROVIDER) {
    throw new Error("createXeroClient requires a Xero connection");
  }
  const baseUrl = (deps.apiBaseUrl ?? XERO_API_BASE_URL).replace(/\/+$/, "");

  const getAccessGrant =
    deps.getAccessGrant ??
    (async () => {
      // Always the CURRENT row: tokens rotate, a snapshot goes stale.
      const latest = await prisma.accountingConnection.findFirst({
        where: { id: connection.id, companyId: connection.companyId },
      });
      if (!latest) throw new AccountingConnectionNotFoundError(connection.id);
      return getValidXeroAccessToken(latest, deps);
    });

  // ----------------------------------------------------------- transport

  async function discard(response: Response): Promise<void> {
    try {
      await response.body?.cancel();
    } catch {
      // The body is not needed.
    }
  }

  async function send(
    method: "GET" | "POST" | "PUT",
    path: string,
    options: { query?: Record<string, string>; body?: unknown } = {},
  ): Promise<unknown> {
    const url = new URL(`${baseUrl}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      url.searchParams.set(key, value);
    }

    const grant = await getAccessGrant();
    const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    const hasBody = method !== "GET";
    let response: Response;
    try {
      response = await fetchImpl(url.toString(), {
        method,
        headers: {
          Authorization: `Bearer ${grant.accessToken}`,
          "Xero-tenant-id": grant.tenantId,
          Accept: "application/json",
          ...(hasBody ? { "Content-Type": "application/json" } : {}),
        },
        ...(hasBody ? { body: stringifyAmountBody(options.body) } : {}),
        signal: AbortSignal.timeout(deps.timeoutMs ?? XERO_DEFAULT_TIMEOUT_MS),
        // Never follow a redirect with the bearer token attached.
        redirect: "error",
      });
    } catch {
      throw new XeroTransientError("network");
    }

    if (response.status === 401 || response.status === 403) {
      await discard(response);
      throw new AccountingReconnectRequiredError(XERO_PROVIDER_LABEL);
    }
    if (response.status === 429) {
      await discard(response);
      throw new XeroTransientError("rate_limited");
    }
    if (response.status >= 500) {
      await discard(response);
      throw new XeroTransientError("server_error");
    }

    let json: unknown;
    try {
      json = JSON.parse(await response.text());
    } catch {
      throw new XeroTransientError("bad_response");
    }

    if (!response.ok) {
      const messages = extractFaultMessages(json);
      if (messages.length === 0)
        throw new XeroTransientError("unexpected_status");
      throw new XeroApiFaultError(messages, response.status);
    }
    return json;
  }

  /** The array Xero wraps every result in, e.g. `{ "Contacts": [...] }`. */
  function resultRows(json: unknown, key: string): unknown[] {
    const rows = isRecord(json) ? json[key] : undefined;
    if (!Array.isArray(rows)) throw new XeroTransientError("bad_response");
    return rows;
  }

  async function list(
    path: string,
    key: string,
    where: string,
  ): Promise<unknown[]> {
    return resultRows(await send("GET", path, { query: { where } }), key);
  }

  /**
   * Create-or-update write of one record. A 200 whose element still carries
   * ValidationErrors is a refusal, not a success.
   */
  async function write(
    method: "POST" | "PUT",
    path: string,
    key: string,
    idKey: string,
    body: unknown,
  ): Promise<XeroEntity> {
    const rows = resultRows(await send(method, path, { body }), key);
    const first = rows[0];
    const problems = validationMessages(first);
    if (problems.length > 0) {
      throw new XeroApiFaultError(
        problems.slice(0, MAX_REPORTED_MESSAGES),
        200,
      );
    }
    return parseEntity(first, idKey);
  }

  // ------------------------------------------------------------- accounts

  async function listAccounts(type: "REVENUE" | "BANK"): Promise<AccountRow[]> {
    const rows = await list("/Accounts", "Accounts", `Type=="${type}"`);
    return rows
      .filter(isRecord)
      .filter(
        (row) =>
          row.Type === type &&
          (row.Status === undefined || row.Status === "ACTIVE"),
      )
      .flatMap((row) => {
        const code = text(row.Code);
        return code ? [{ code, currency: text(row.CurrencyCode) }] : [];
      })
      .sort((a, b) => compareCodes(a.code, b.code));
  }

  /** Per-instance caches; a failure is not cached so the next call retries. */
  let revenueAccount: Promise<string> | null = null;
  let bankAccounts: Promise<AccountRow[]> | null = null;

  function getRevenueAccountCode(): Promise<string> {
    revenueAccount ??= listAccounts("REVENUE")
      .then((accounts) => {
        const first = accounts[0];
        if (!first) {
          throw new AccountingInvalidInputError(
            "Xero has no active revenue account to post invoices to. Add one in Xero first.",
          );
        }
        return first.code;
      })
      .catch((error: unknown) => {
        revenueAccount = null;
        throw error;
      });
    return revenueAccount;
  }

  function getBankAccounts(): Promise<AccountRow[]> {
    bankAccounts ??= listAccounts("BANK").catch((error: unknown) => {
      bankAccounts = null;
      throw error;
    });
    return bankAccounts;
  }

  async function getBankAccountCode(currency: string): Promise<string> {
    const accounts = await getBankAccounts();
    if (accounts.length === 0) {
      throw new AccountingInvalidInputError(
        "Xero has no active bank account to record payments against. Add one in Xero first.",
      );
    }
    const wanted = currency.toUpperCase();
    const match = accounts.find(
      (account) =>
        account.currency === null || account.currency.toUpperCase() === wanted,
    );
    if (!match) {
      throw new AccountingInvalidInputError(
        `Xero has no active bank account in ${wanted} to record the payment against. Add one in Xero first.`,
      );
    }
    return match.code;
  }

  // ------------------------------------------------------------ contacts

  function contactFields(
    customer: AccountingCustomerDto,
    name: string,
  ): Record<string, unknown> {
    const phone = customer.phone?.trim();
    return {
      Name: name,
      ...(customer.email ? { EmailAddress: customer.email } : {}),
      // A number longer than Xero's limit is left out rather than truncated
      // into a different, wrong number.
      ...(phone && phone.length <= MAX_PHONE_LENGTH
        ? { Phones: [{ PhoneType: "DEFAULT", PhoneNumber: phone }] }
        : {}),
    };
  }

  async function withNameCollisionRetry<T>(
    name: string,
    run: (contactName: string) => Promise<T>,
  ): Promise<T> {
    try {
      return await run(name.slice(0, MAX_CONTACT_NAME_LENGTH));
    } catch (error) {
      if (
        error instanceof XeroApiFaultError &&
        error.matches(DUPLICATE_CONTACT_NAME)
      ) {
        return run(withCollisionSuffix(name));
      }
      throw error;
    }
  }

  async function findCustomerByEmail(
    email: string,
  ): Promise<ExternalRecordRef | null> {
    const wanted = email.trim();
    const literal = xeroWhereLiteral(wanted);
    if (!literal) return null;

    const rows = await list(
      "/Contacts",
      "Contacts",
      `EmailAddress==${literal}`,
    );
    const matches = rows
      .filter(isRecord)
      .filter((row) => {
        const address = row.EmailAddress;
        return (
          typeof address === "string" &&
          address.trim().toLowerCase() === wanted.toLowerCase() &&
          row.ContactStatus !== "ARCHIVED"
        );
      })
      .map((row) => parseEntity(row, "ContactID"))
      .sort((a, b) => a.id.localeCompare(b.id));
    return matches[0] ? toRef(matches[0]) : null;
  }

  async function createCustomer(
    customer: AccountingCustomerDto,
  ): Promise<ExternalRecordRef> {
    return withNameCollisionRetry(customer.name, async (name) =>
      toRef(
        await write(
          "POST",
          "/Contacts",
          "Contacts",
          "ContactID",
          contactFields(customer, name),
        ),
      ),
    );
  }

  async function updateCustomer(
    existing: ExternalRecordRef,
    customer: AccountingCustomerDto,
  ): Promise<ExternalRecordRef> {
    return withNameCollisionRetry(customer.name, async (name) =>
      toRef(
        await write("POST", "/Contacts", "Contacts", "ContactID", {
          ContactID: existing.externalId,
          ...contactFields(customer, name),
        }),
      ),
    );
  }

  // ------------------------------------------------------------- invoices

  /**
   * Pure checks, run BEFORE any network call: every amount is a valid minor
   * string, there is at least one line, and lines - discount + tax equals the
   * total Aera sent.
   */
  function validateInvoice(invoice: AccountingInvoiceDto): void {
    if (invoice.lines.length === 0) {
      throw new AccountingInvalidInputError(
        `Invoice ${invoice.invoiceNumber} has no line items, which Xero requires`,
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
    accountCode: string,
  ): Record<string, unknown> {
    const exponent = currencyExponent(invoice.currency);
    const lineItem = (description: string, amount: AccountingAmount) => ({
      Description: description,
      Quantity: 1,
      UnitAmount: amount,
      AccountCode: accountCode,
      TaxType: "NONE",
    });

    const lines = invoice.lines.map((line) =>
      lineItem(
        line.description,
        AccountingAmount.fromMinor(line.amountMinor, exponent),
      ),
    );
    if (BigInt(invoice.discountMinor) > 0n) {
      lines.push(
        lineItem(
          DISCOUNT_LINE_DESCRIPTION,
          AccountingAmount.fromMinor(invoice.discountMinor, exponent, {
            negate: true,
          }),
        ),
      );
    }
    if (BigInt(invoice.taxMinor) > 0n) {
      lines.push(
        lineItem(
          TAX_LINE_DESCRIPTION,
          AccountingAmount.fromMinor(invoice.taxMinor, exponent),
        ),
      );
    }

    return {
      Type: "ACCREC",
      Status: "AUTHORISED",
      Contact: { ContactID: invoice.customerExternalId },
      Date: invoice.issueDate,
      ...(invoice.dueDate ? { DueDate: invoice.dueDate } : {}),
      InvoiceNumber: invoice.invoiceNumber,
      CurrencyCode: invoice.currency,
      LineAmountTypes: "Exclusive",
      LineItems: lines,
    };
  }

  /** Throws unless Xero stored exactly the total Aera sent. */
  function verifyInvoiceTotal(
    entity: XeroEntity,
    invoice: AccountingInvoiceDto,
  ): void {
    const exponent = currencyExponent(invoice.currency);
    // Above 2^53 minor units the JSON number Xero echoes back is itself a
    // rounded float, so a comparison would be meaningless.
    if (BigInt(invoice.totalMinor) > BigInt(Number.MAX_SAFE_INTEGER)) return;
    const total = entity.raw.Total;
    if (typeof total !== "number") throw new XeroTransientError("bad_response");
    const recorded = total.toFixed(exponent);
    const expected = minorToDecimalString(invoice.totalMinor, exponent);
    if (recorded !== expected) {
      throw new XeroTotalMismatchError(
        invoice.invoiceNumber,
        expected,
        recorded,
      );
    }
  }

  async function findInvoiceByNumber(
    invoice: AccountingInvoiceDto,
  ): Promise<ExternalRecordRef | null> {
    const literal = xeroWhereLiteral(invoice.invoiceNumber);
    if (!literal) return null;

    const rows = await list(
      "/Invoices",
      "Invoices",
      `InvoiceNumber==${literal}`,
    );
    const wantedContact = invoice.customerExternalId.toLowerCase();
    const matches = rows
      .filter(isRecord)
      .filter(
        (row) =>
          (row.Type === undefined || row.Type === "ACCREC") &&
          isRecord(row.Contact) &&
          typeof row.Contact.ContactID === "string" &&
          row.Contact.ContactID.toLowerCase() === wantedContact,
      )
      .map((row) => parseEntity(row, "InvoiceID"))
      .sort((a, b) => a.id.localeCompare(b.id));
    return matches[0] ? toRef(matches[0]) : null;
  }

  async function updateInvoice(
    existing: ExternalRecordRef,
    invoice: AccountingInvoiceDto,
  ): Promise<ExternalRecordRef> {
    validateInvoice(invoice);
    const accountCode = await getRevenueAccountCode();
    const entity = await write("POST", "/Invoices", "Invoices", "InvoiceID", {
      InvoiceID: existing.externalId,
      ...invoiceFields(invoice, accountCode),
    });
    verifyInvoiceTotal(entity, invoice);
    return toRef(entity);
  }

  async function createInvoice(
    invoice: AccountingInvoiceDto,
  ): Promise<ExternalRecordRef> {
    validateInvoice(invoice);
    const orphan = await findInvoiceByNumber(invoice);
    if (orphan) return updateInvoice(orphan, invoice);

    const accountCode = await getRevenueAccountCode();
    const entity = await write(
      "POST",
      "/Invoices",
      "Invoices",
      "InvoiceID",
      invoiceFields(invoice, accountCode),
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
    const accountCode = await getBankAccountCode(payment.currency);
    const entity = await write("PUT", "/Payments", "Payments", "PaymentID", {
      Invoice: { InvoiceID: payment.invoiceExternalId },
      Account: { Code: accountCode },
      Date: payment.date,
      Amount: amount,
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

/** Production wiring helper, called from accounting.bootstrap.ts. */
export function registerXeroProvider(
  registry: AccountingProviderRegistry,
  deps: XeroClientDeps = {},
): void {
  registry.register(XERO_PROVIDER, (connection) =>
    createXeroClient(connection, deps),
  );
}
