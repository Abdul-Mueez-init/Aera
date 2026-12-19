import { randomUUID } from "node:crypto";
import { AppError } from "../../common/errors.js";
import { logger } from "../../common/logger.js";
import { prisma } from "../../db/prisma.js";
import {
  ImportFileError,
  nameAddressKey,
  parseCustomerImport,
  digitsOnly,
  type NormalizedImportRow,
  type ParsedImport,
} from "./customer-import.parser.js";

/**
 * Customer CSV import (task 2.3, slice A).
 *
 * preview: reads only, reports what a commit would do.
 * commit: re-parses and re-validates the CSV itself (it never trusts a prior
 * preview), then creates every importable row — customer and address
 * together — in ONE transaction, under a per-company advisory lock so two
 * overlapping commits cannot both create the same customer.
 *
 * Duplicates (existing active customer, or an earlier row in the same file)
 * are skipped and reported. Nothing is ever merged or overwritten.
 */

const EXISTING_PAGE_SIZE = 1000;

export type ImportRowStatus = "ok" | "created" | "duplicate" | "error";

export interface ImportRowResult {
  row: number;
  status: ImportRowStatus;
  name?: string;
  reason?: string;
  customerId?: string;
}

interface Hit {
  /** Set when the match is an earlier row in the same file. */
  rowNumber?: number;
}

interface DuplicateIndex {
  byEmail: Map<string, Hit>;
  byPhone: Map<string, Hit>;
  byNameAddress: Map<string, Hit>;
}

interface ExistingCustomer {
  id: string;
  firstName: string;
  lastName: string;
  email: string | null;
  phone: string | null;
  serviceAddresses: Array<{ line1: string }>;
}

type FetchExistingPage = (
  afterId: string | undefined,
) => Promise<ExistingCustomer[]>;

function toAppError(error: unknown): unknown {
  return error instanceof ImportFileError
    ? new AppError(error.code, error.message, 422)
    : error;
}

function parseOrThrow(csv: string): ParsedImport {
  try {
    return parseCustomerImport(csv);
  } catch (error) {
    throw toAppError(error);
  }
}

/** Loads every ACTIVE customer of one company into lookup maps. */
async function loadDuplicateIndex(
  fetchPage: FetchExistingPage,
): Promise<DuplicateIndex> {
  const index: DuplicateIndex = {
    byEmail: new Map(),
    byPhone: new Map(),
    byNameAddress: new Map(),
  };
  let afterId: string | undefined;
  for (;;) {
    const page = await fetchPage(afterId);
    for (const customer of page) {
      if (customer.email) {
        index.byEmail.set(customer.email.trim().toLowerCase(), {});
      }
      const phoneDigits = customer.phone ? digitsOnly(customer.phone) : "";
      if (phoneDigits) {
        index.byPhone.set(phoneDigits, {});
      }
      for (const address of customer.serviceAddresses) {
        index.byNameAddress.set(
          nameAddressKey(customer.firstName, customer.lastName, address.line1),
          {},
        );
      }
    }
    const last = page[page.length - 1];
    if (!last || page.length < EXISTING_PAGE_SIZE) {
      return index;
    }
    afterId = last.id;
  }
}

function duplicateReason(
  what: string,
  hit: Hit,
  withinFile: (rowNumber: number) => string,
): string {
  return hit.rowNumber === undefined
    ? `Already in Aera: a customer with this ${what} exists.`
    : withinFile(hit.rowNumber);
}

/**
 * A row WITH an email is matched on email only. A row without one is matched
 * on phone, then on first + last name + address line.
 */
function findDuplicate(
  keys: NormalizedImportRow["keys"],
  index: DuplicateIndex,
): string | null {
  if (keys.email) {
    const hit = index.byEmail.get(keys.email);
    return hit
      ? duplicateReason(
          "email address",
          hit,
          (n) => `Same email address as row ${n} in this file.`,
        )
      : null;
  }
  if (keys.phoneDigits) {
    const hit = index.byPhone.get(keys.phoneDigits);
    if (hit) {
      return duplicateReason(
        "phone number",
        hit,
        (n) => `Same phone number as row ${n} in this file.`,
      );
    }
  }
  if (keys.nameAddress) {
    const hit = index.byNameAddress.get(keys.nameAddress);
    if (hit) {
      return duplicateReason(
        "name and street address",
        hit,
        (n) => `Same name and street address as row ${n} in this file.`,
      );
    }
  }
  return null;
}

interface Classified {
  results: ImportRowResult[];
  /** Importable rows, in file order, paired with the row number. */
  toCreate: Array<{ row: number; value: NormalizedImportRow }>;
}

/** Splits parsed rows into error / duplicate / importable, in file order. */
function classifyRows(
  parsed: ParsedImport,
  index: DuplicateIndex,
  okStatus: "ok" | "created",
): Classified {
  const results: ImportRowResult[] = [];
  const toCreate: Classified["toCreate"] = [];
  for (const row of parsed.rows) {
    if (!row.ok) {
      results.push({
        row: row.rowNumber,
        status: "error",
        name: row.name,
        reason: row.reason,
      });
      continue;
    }
    const duplicate = findDuplicate(row.value.keys, index);
    if (duplicate) {
      results.push({
        row: row.rowNumber,
        status: "duplicate",
        name: row.name,
        reason: duplicate,
      });
      continue;
    }
    const hit: Hit = { rowNumber: row.rowNumber };
    const { keys } = row.value;
    if (keys.email) {
      index.byEmail.set(keys.email, hit);
    }
    if (keys.phoneDigits) {
      index.byPhone.set(keys.phoneDigits, hit);
    }
    if (keys.nameAddress) {
      index.byNameAddress.set(keys.nameAddress, hit);
    }
    toCreate.push({ row: row.rowNumber, value: row.value });
    results.push({ row: row.rowNumber, status: okStatus, name: row.name });
  }
  return { results, toCreate };
}

function countBy(results: ImportRowResult[], status: ImportRowStatus): number {
  return results.filter((result) => result.status === status).length;
}

export async function previewCustomerImport(companyId: string, csv: string) {
  const parsed = parseOrThrow(csv);
  const index = await loadDuplicateIndex((afterId) =>
    prisma.customer.findMany({
      where: { companyId, status: "ACTIVE" },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        phone: true,
        serviceAddresses: { select: { line1: true } },
      },
      orderBy: { id: "asc" },
      take: EXISTING_PAGE_SIZE,
      ...(afterId ? { cursor: { id: afterId }, skip: 1 } : {}),
    }),
  );
  const { results } = classifyRows(parsed, index, "ok");
  return {
    summary: {
      total: results.length,
      ok: countBy(results, "ok"),
      duplicate: countBy(results, "duplicate"),
      error: countBy(results, "error"),
    },
    ignoredColumns: parsed.ignoredColumns,
    rows: results,
  };
}

export async function commitCustomerImport(companyId: string, csv: string) {
  const parsed = parseOrThrow(csv);

  const results = await prisma.$transaction(
    async (tx) => {
      // Held until this transaction ends. A second commit for the same
      // company waits here, then sees the first one's customers below.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`customer-import:${companyId}`}, 0))`;

      const index = await loadDuplicateIndex((afterId) =>
        tx.customer.findMany({
          where: { companyId, status: "ACTIVE" },
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
            serviceAddresses: { select: { line1: true } },
          },
          orderBy: { id: "asc" },
          take: EXISTING_PAGE_SIZE,
          ...(afterId ? { cursor: { id: afterId }, skip: 1 } : {}),
        }),
      );
      const classified = classifyRows(parsed, index, "created");
      if (classified.toCreate.length === 0) {
        return classified.results;
      }

      const created = classified.toCreate.map(({ row, value }) => ({
        row,
        value,
        customerId: randomUUID(),
      }));
      await tx.customer.createMany({
        data: created.map(({ value, customerId }) => ({
          id: customerId,
          companyId,
          firstName: value.firstName,
          lastName: value.lastName,
          email: value.email,
          phone: value.phone,
          notes: value.notes,
        })),
      });
      const addresses = created.flatMap(({ value, customerId }) =>
        value.address ? [{ customerId, address: value.address }] : [],
      );
      if (addresses.length > 0) {
        await tx.serviceAddress.createMany({
          data: addresses.map(({ customerId, address }) => ({
            id: randomUUID(),
            companyId,
            customerId,
            ...address,
          })),
        });
      }

      const idByRow = new Map(
        created.map(({ row, customerId }) => [row, customerId]),
      );
      return classified.results.map((result) =>
        result.status === "created"
          ? { ...result, customerId: idByRow.get(result.row) }
          : result,
      );
    },
    { maxWait: 10_000, timeout: 60_000 },
  );

  const summary = {
    total: results.length,
    created: countBy(results, "created"),
    duplicate: countBy(results, "duplicate"),
    error: countBy(results, "error"),
  };
  // Counts only — never names, emails or phone numbers.
  logger.info({ companyId, ...summary }, "Customer import committed");

  return { summary, ignoredColumns: parsed.ignoredColumns, rows: results };
}
