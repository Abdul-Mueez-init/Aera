/**
 * Task 2.2a — full company data export ("your data is yours").
 *
 * Streams one JSON document describing everything the company owns. Rows are
 * read in keyset pages (`id > lastId`, `take: pageSize`) and written as they
 * arrive, so memory stays bounded by one page no matter how large the company
 * is, and the first byte leaves before the last row is read.
 *
 * Safety properties (each one is covered by tests/company-export.test.ts):
 * - Tenant scope: every query filters by the `companyId` argument, which the
 *   route takes from the verified access token, never from the client.
 * - No secrets: every section uses an explicit `select` allowlist. A column
 *   added to the schema later is NOT exported until it is listed here.
 * - Never looks finished when it is not: the document only becomes valid JSON
 *   when the closing `counts` object is written. A dropped connection or a
 *   failure leaves truncated, unparseable output.
 */
import { AppError } from "../../common/errors.js";
import { prisma } from "../../db/prisma.js";

export const EXPORT_FORMAT_VERSION = 1;
export const EXPORT_PAGE_SIZE = 500;
/** Hard ceiling for one export; the route aborts the stream after this. */
export const EXPORT_MAX_DURATION_MS = 15 * 60 * 1000;

export interface ExportSink {
  /** Resolves when the chunk is accepted; rejects when the reader is gone. */
  write(chunk: string): Promise<void>;
}

export interface ExportOptions {
  pageSize?: number;
  signal?: AbortSignal;
  now?: Date;
}

type Row = { id: string };
type PageFetcher = (
  companyId: string,
  afterId: string | undefined,
  take: number,
) => Promise<Row[]>;

const after = (afterId: string | undefined) =>
  afterId ? { id: { gt: afterId } } : {};

/**
 * Sections in output order. Parents come before children. Soft-deleted rows
 * are included on purpose (their `deletedAt` is exported): it is the owner's
 * data even after it was removed from the screens.
 */
const SECTIONS: ReadonlyArray<{ key: string; fetchPage: PageFetcher }> = [
  {
    key: "customers",
    fetchPage: (companyId, afterId, take) =>
      prisma.customer.findMany({
        where: { companyId, ...after(afterId) },
        orderBy: { id: "asc" },
        take,
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          phone: true,
          notes: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          deletedAt: true,
        },
      }),
  },
  {
    key: "serviceAddresses",
    fetchPage: (companyId, afterId, take) =>
      prisma.serviceAddress.findMany({
        where: { companyId, ...after(afterId) },
        orderBy: { id: "asc" },
        take,
        select: {
          id: true,
          customerId: true,
          label: true,
          line1: true,
          line2: true,
          city: true,
          region: true,
          postalCode: true,
          countryCode: true,
          lat: true,
          lng: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
  },
  {
    key: "equipment",
    fetchPage: (companyId, afterId, take) =>
      prisma.equipment.findMany({
        where: { companyId, ...after(afterId) },
        orderBy: { id: "asc" },
        take,
        // nameplatePhotoKey is a private storage key; photo files are not part
        // of this export, so the key would be meaningless to the reader.
        select: {
          id: true,
          customerId: true,
          serviceAddressId: true,
          type: true,
          make: true,
          model: true,
          serialNumber: true,
          installDate: true,
          notes: true,
          createdAt: true,
          updatedAt: true,
          deletedAt: true,
        },
      }),
  },
  {
    key: "serviceAgreements",
    fetchPage: (companyId, afterId, take) =>
      prisma.serviceAgreement.findMany({
        where: { companyId, ...after(afterId) },
        orderBy: { id: "asc" },
        take,
        select: {
          id: true,
          customerId: true,
          equipmentId: true,
          planName: true,
          status: true,
          startDate: true,
          endDate: true,
          visitsIncluded: true,
          priceMinor: true,
          currency: true,
          billingCycle: true,
          autoRenew: true,
          notes: true,
          createdAt: true,
          updatedAt: true,
          deletedAt: true,
        },
      }),
  },
  {
    key: "serviceAgreementVisits",
    fetchPage: (companyId, afterId, take) =>
      prisma.serviceAgreementVisit.findMany({
        where: { companyId, ...after(afterId) },
        orderBy: { id: "asc" },
        take,
        select: { id: true, agreementId: true, jobId: true, consumedAt: true },
      }),
  },
  {
    key: "pricebookItems",
    fetchPage: (companyId, afterId, take) =>
      prisma.pricebookItem.findMany({
        where: { companyId, ...after(afterId) },
        orderBy: { id: "asc" },
        take,
        select: {
          id: true,
          name: true,
          description: true,
          unitPriceMinor: true,
          category: true,
          isActive: true,
          sortOrder: true,
          createdAt: true,
          updatedAt: true,
          deletedAt: true,
        },
      }),
  },
  {
    key: "jobs",
    fetchPage: (companyId, afterId, take) =>
      prisma.job.findMany({
        where: { companyId, ...after(afterId) },
        orderBy: { id: "asc" },
        take,
        // Handshake counters/lock times are operational state, not business
        // data, so they are left out (the verified-at time is kept).
        select: {
          id: true,
          jobNumber: true,
          customerId: true,
          serviceAddressId: true,
          serviceRequestId: true,
          sourceQuoteId: true,
          callbackOfJobId: true,
          assignedTechnicianId: true,
          type: true,
          status: true,
          priority: true,
          serviceType: true,
          problemDescription: true,
          scheduledStart: true,
          scheduledEnd: true,
          startedAt: true,
          completedAt: true,
          completionSummary: true,
          reviewState: true,
          reviewedAt: true,
          reviewNote: true,
          handshakeVerifiedAt: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
  },
  {
    key: "jobParts",
    fetchPage: (companyId, afterId, take) =>
      prisma.jobPart.findMany({
        where: { companyId, ...after(afterId) },
        orderBy: { id: "asc" },
        take,
        select: {
          id: true,
          jobId: true,
          name: true,
          quantity: true,
          unitPriceMinor: true,
          currency: true,
          createdAt: true,
        },
      }),
  },
  {
    key: "quotes",
    fetchPage: (companyId, afterId, take) =>
      prisma.quote.findMany({
        where: { companyId, ...after(afterId) },
        orderBy: { id: "asc" },
        take,
        // shareToken is a deprecated public-link bearer secret: never exported.
        select: {
          id: true,
          customerId: true,
          jobId: true,
          serviceRequestId: true,
          basisJobId: true,
          supersedesQuoteId: true,
          supersededByQuoteId: true,
          kind: true,
          status: true,
          assumptions: true,
          exclusions: true,
          subtotalMinor: true,
          discountMinor: true,
          taxMinor: true,
          taxRateBps: true,
          totalMinor: true,
          currency: true,
          expiresAt: true,
          sentAt: true,
          approvedAt: true,
          declinedAt: true,
          depositType: true,
          depositValue: true,
          depositMinor: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
  },
  {
    key: "quoteItems",
    fetchPage: (companyId, afterId, take) =>
      prisma.quoteItem.findMany({
        where: { companyId, ...after(afterId) },
        orderBy: { id: "asc" },
        take,
        select: {
          id: true,
          quoteId: true,
          description: true,
          quantity: true,
          unitPriceMinor: true,
          totalMinor: true,
          sortOrder: true,
        },
      }),
  },
  {
    key: "quoteFollowUpAttempts",
    fetchPage: (companyId, afterId, take) =>
      prisma.quoteFollowUpAttempt.findMany({
        where: { companyId, ...after(afterId) },
        orderBy: { id: "asc" },
        take,
        // phoneDigits is what a do-not-call block is matched on, so it leaves
        // with the history. callId, bodyFingerprint and credentialId are
        // internal retry and key bookkeeping.
        select: {
          id: true,
          quoteId: true,
          customerId: true,
          outcome: true,
          phoneDigits: true,
          note: true,
          createdAt: true,
        },
      }),
  },
  {
    key: "invoices",
    fetchPage: (companyId, afterId, take) =>
      prisma.invoice.findMany({
        where: { companyId, ...after(afterId) },
        orderBy: { id: "asc" },
        take,
        select: {
          id: true,
          invoiceNumber: true,
          customerId: true,
          jobId: true,
          quoteId: true,
          serviceRequestId: true,
          kind: true,
          status: true,
          subtotalMinor: true,
          discountMinor: true,
          taxMinor: true,
          totalMinor: true,
          amountPaidMinor: true,
          balanceDueMinor: true,
          currency: true,
          dueAt: true,
          issuedAt: true,
          paidAt: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
  },
  {
    key: "invoiceItems",
    fetchPage: (companyId, afterId, take) =>
      prisma.invoiceItem.findMany({
        where: { companyId, ...after(afterId) },
        orderBy: { id: "asc" },
        take,
        select: {
          id: true,
          invoiceId: true,
          description: true,
          quantity: true,
          unitPriceMinor: true,
          totalMinor: true,
          sortOrder: true,
          sourceType: true,
          sourceId: true,
        },
      }),
  },
  {
    key: "payments",
    fetchPage: (companyId, afterId, take) =>
      prisma.payment.findMany({
        where: { companyId, ...after(afterId) },
        orderBy: { id: "asc" },
        take,
        // idempotencyKey is internal retry bookkeeping, not business data.
        select: {
          id: true,
          invoiceId: true,
          amountMinor: true,
          currency: true,
          method: true,
          provider: true,
          providerPaymentId: true,
          reference: true,
          receivedAt: true,
          createdAt: true,
        },
      }),
  },
  {
    key: "refunds",
    fetchPage: (companyId, afterId, take) =>
      prisma.refund.findMany({
        where: { companyId, ...after(afterId) },
        orderBy: { id: "asc" },
        take,
        select: {
          id: true,
          paymentId: true,
          invoiceId: true,
          amountMinor: true,
          reason: true,
          providerRefundId: true,
          status: true,
          createdAt: true,
        },
      }),
  },
  {
    key: "teamMembers",
    fetchPage: async (companyId, afterId, take) => {
      const members = await prisma.companyMember.findMany({
        where: { companyId, ...after(afterId) },
        orderBy: { id: "asc" },
        take,
        // Never selects passwordHash, invitationTokenHash or its expiry.
        select: {
          id: true,
          userId: true,
          role: true,
          status: true,
          createdAt: true,
          user: {
            select: {
              email: true,
              phone: true,
              firstName: true,
              lastName: true,
              isActive: true,
            },
          },
        },
      });
      return members.map(({ user, ...member }) => ({ ...member, ...user }));
    },
  },
];

/** BigInt money is written as a string; Decimal and Date serialise via toJSON. */
function toJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    typeof item === "bigint" ? item.toString() : item,
  );
}

/**
 * One export per company at a time (in this API process): a second request
 * while one runs would only double the database load. Returns a release
 * function, or null when an export is already running.
 */
const exportsInFlight = new Set<string>();

export function beginCompanyExport(companyId: string): (() => void) | null {
  if (exportsInFlight.has(companyId)) {
    return null;
  }
  exportsInFlight.add(companyId);
  return () => {
    exportsInFlight.delete(companyId);
  };
}

/**
 * Writes the whole export to `sink` and resolves with the row count per
 * section. Throws (after possibly writing part of the document) if the
 * company is missing, the signal aborts, a query fails or the sink rejects.
 * Throws AppError COMPANY_NOT_FOUND before writing anything.
 */
export async function streamCompanyExport(
  companyId: string,
  sink: ExportSink,
  options: ExportOptions = {},
): Promise<Record<string, number>> {
  const pageSize = options.pageSize ?? EXPORT_PAGE_SIZE;
  const exportedAt = (options.now ?? new Date()).toISOString();
  const signal = options.signal;

  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new Error("pageSize must be a positive integer");
  }

  const company = await prisma.company.findUnique({
    where: { id: companyId },
    select: {
      id: true,
      name: true,
      slug: true,
      timezone: true,
      defaultCurrency: true,
      phone: true,
      taxId: true,
      headquartersAddress: true,
      headquartersLatitude: true,
      headquartersLongitude: true,
      serviceRadiusKm: true,
      bookingMode: true,
      travelBufferMinutes: true,
      requireCompletionReview: true,
      emergencyAuthorizationAllowed: true,
      defaultDepositType: true,
      defaultDepositValue: true,
      createdAt: true,
      updatedAt: true,
    },
  });
  if (!company) {
    throw new AppError("COMPANY_NOT_FOUND", "Company not found", 404);
  }

  await sink.write(
    `{"exportVersion":${EXPORT_FORMAT_VERSION},"exportedAt":${toJson(exportedAt)},"company":${toJson(company)}`,
  );

  const counts: Record<string, number> = {};
  for (const section of SECTIONS) {
    await sink.write(`,${toJson(section.key)}:[`);

    let count = 0;
    let lastId: string | undefined;
    for (;;) {
      signal?.throwIfAborted();
      const rows = await section.fetchPage(companyId, lastId, pageSize);
      const last = rows[rows.length - 1];
      if (!last) {
        break;
      }

      let chunk = "";
      for (const row of rows) {
        chunk += (count === 0 ? "" : ",") + toJson(row);
        count += 1;
      }
      await sink.write(chunk);

      if (rows.length < pageSize) {
        break;
      }
      lastId = last.id;
    }

    await sink.write("]");
    counts[section.key] = count;
  }

  signal?.throwIfAborted();
  // Written last: only a complete document is valid JSON.
  await sink.write(`,"counts":${toJson(counts)}}`);
  return counts;
}
