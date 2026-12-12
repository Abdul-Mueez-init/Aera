import type {
  Customer,
  Invoice,
  InvoiceItem,
  Payment,
} from "../../generated/prisma/index.js";
import { todayInTimezone } from "../ai/tools/timezone.util.js";
import type {
  AccountingCustomerDto,
  AccountingInvoiceDto,
  AccountingPaymentDto,
} from "./accounting-provider.port.js";
import { AccountingRecordSyncError } from "./accounting-sync.errors.js";

/**
 * Pure Aera-row -> normalized-DTO translation. No I/O, so every rule here is
 * unit-testable and the engine stays about orchestration.
 */

/** Trimmed email, or undefined when absent/blank. Case is left to the provider. */
export function normalizeEmail(email: string | null): string | undefined {
  const trimmed = email?.trim();
  return trimmed ? trimmed : undefined;
}

export function toCustomerDto(
  customer: Pick<Customer, "id" | "firstName" | "lastName" | "email" | "phone">,
): AccountingCustomerDto {
  const name = `${customer.firstName} ${customer.lastName}`
    .replace(/\s+/g, " ")
    .trim();
  if (!name) {
    // Both accounting systems require a display name; failing here gives the
    // owner a clear reason instead of an opaque provider rejection.
    throw new AccountingRecordSyncError(
      `Customer ${customer.id} has no name, which the accounting system requires`,
    );
  }
  const email = normalizeEmail(customer.email);
  const phone = customer.phone?.trim();
  return {
    name,
    ...(email ? { email } : {}),
    ...(phone ? { phone } : {}),
  };
}

type InvoiceForSync = Pick<
  Invoice,
  | "invoiceNumber"
  | "currency"
  | "totalMinor"
  | "discountMinor"
  | "taxMinor"
  | "issuedAt"
  | "dueAt"
  | "createdAt"
> & { items: Pick<InvoiceItem, "description" | "totalMinor" | "sortOrder">[] };

/**
 * `items` must already be in display order (the engine queries `sortOrder asc`).
 * Dates are resolved to calendar dates in the company's timezone so an invoice
 * issued at 10pm local does not land on the next day in the books.
 * `issuedAt` is null only on data written before issue-stamping existed; the
 * creation date is the closest honest substitute.
 */
export function toInvoiceDto(
  invoice: InvoiceForSync,
  customerExternalId: string,
  timeZone: string,
): AccountingInvoiceDto {
  return {
    customerExternalId,
    invoiceNumber: invoice.invoiceNumber,
    issueDate: todayInTimezone(timeZone, invoice.issuedAt ?? invoice.createdAt),
    ...(invoice.dueAt
      ? { dueDate: todayInTimezone(timeZone, invoice.dueAt) }
      : {}),
    currency: invoice.currency,
    totalMinor: invoice.totalMinor.toString(),
    discountMinor: invoice.discountMinor.toString(),
    taxMinor: invoice.taxMinor.toString(),
    lines: invoice.items.map((item) => ({
      description: item.description,
      amountMinor: item.totalMinor.toString(),
    })),
  };
}

export function toPaymentDto(
  payment: Pick<Payment, "amountMinor" | "currency" | "method" | "receivedAt">,
  invoiceExternalId: string,
  customerExternalId: string,
  timeZone: string,
): AccountingPaymentDto {
  return {
    invoiceExternalId,
    customerExternalId,
    amountMinor: payment.amountMinor.toString(),
    currency: payment.currency,
    date: todayInTimezone(timeZone, payment.receivedAt),
    method: payment.method,
  };
}
