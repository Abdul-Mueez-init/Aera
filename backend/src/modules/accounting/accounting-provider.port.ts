/**
 * Provider-agnostic contract between the accounting sync engine (task 1.9) and
 * a concrete accounting system (QuickBooks Online in 1.10, Xero in 1.11).
 *
 * The engine depends only on this file. Adapters translate these normalized
 * DTOs to and from the provider's own API shapes; no provider type, SDK or
 * HTTP detail may leak back through here.
 *
 * Conventions every adapter can rely on:
 *  - Money is always a minor-unit integer carried as a decimal STRING
 *    (e.g. "12550" = 125.50 in `currency`). Never a float, never a number —
 *    BigInt values cannot be JSON-serialized and floats corrupt money.
 *  - Dates are calendar dates "YYYY-MM-DD", already resolved in the company's
 *    own timezone by the engine. Adapters must not re-interpret them in UTC.
 *  - Direction is Aera -> accounting only. Nothing here reads state back for
 *    the engine to apply to Aera; the single read, `findCustomerByEmail`, is
 *    used only to adopt an existing external customer instead of duplicating it.
 *  - Failures are reported by throwing. The engine catches per record, so an
 *    adapter must throw (never return a partial/placeholder ref) when the
 *    provider did not confirm the write.
 */

/** Identifies one record in the external system. */
export interface ExternalRecordRef {
  /** The provider's own ID for the record. */
  externalId: string;
  /**
   * Optimistic-concurrency stamp, if the provider has one (QuickBooks
   * SyncToken, Xero UpdatedDateUTC). Opaque to the engine: it stores whatever
   * the adapter returned and hands it back on the next update.
   */
  externalVersion: string | null;
}

export interface AccountingCustomerDto {
  name: string;
  email?: string;
  phone?: string;
}

export interface AccountingInvoiceLineDto {
  description: string;
  amountMinor: string;
}

export interface AccountingInvoiceDto {
  /** The external ID of the already-synced customer this invoice belongs to. */
  customerExternalId: string;
  /** Aera's human-facing invoice number (QuickBooks DocNumber / Xero InvoiceNumber). */
  invoiceNumber: string;
  issueDate: string;
  dueDate?: string;
  /** ISO 4217 code; applies to every amount on this invoice. */
  currency: string;
  /**
   * Final amount owed before payments: sum(lines) - discount + tax. Sent as
   * its own field so an adapter can verify it rather than re-derive it.
   */
  totalMinor: string;
  discountMinor: string;
  taxMinor: string;
  /** In Aera's display order; amounts are line totals (quantity already applied). */
  lines: AccountingInvoiceLineDto[];
}

export type AccountingPaymentMethod =
  "CASH" | "CARD" | "BANK_TRANSFER" | "OTHER";

export interface AccountingPaymentDto {
  /** The external ID of the already-synced invoice this payment settles. */
  invoiceExternalId: string;
  /**
   * The external ID of the already-synced customer who paid (QuickBooks
   * requires CustomerRef on a Payment; added in 1.10b).
   */
  customerExternalId: string;
  amountMinor: string;
  /** ISO 4217 code; needed to place the decimal point (added in 1.10b). */
  currency: string;
  date: string;
  method?: AccountingPaymentMethod;
}

export interface AccountingProviderClient {
  /** Returns the external customer with this email, or null if none exists. */
  findCustomerByEmail(email: string): Promise<ExternalRecordRef | null>;
  createCustomer(customer: AccountingCustomerDto): Promise<ExternalRecordRef>;
  updateCustomer(
    existing: ExternalRecordRef,
    customer: AccountingCustomerDto,
  ): Promise<ExternalRecordRef>;
  createInvoice(invoice: AccountingInvoiceDto): Promise<ExternalRecordRef>;
  updateInvoice(
    existing: ExternalRecordRef,
    invoice: AccountingInvoiceDto,
  ): Promise<ExternalRecordRef>;
  /** Payments are an immutable ledger in Aera, so there is no update. */
  createPayment(payment: AccountingPaymentDto): Promise<ExternalRecordRef>;
}
