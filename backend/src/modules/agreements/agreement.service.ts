import { AppError } from "../../common/errors.js";
import { prisma } from "../../db/prisma.js";
import type {
  ServiceAgreementBillingCycle,
  ServiceAgreementStatus,
} from "../../generated/prisma/index.js";
import {
  getCompanyTimezone,
  todayInTimezone,
} from "../ai/tools/timezone.util.js";

export interface AgreementFilters {
  companyId: string;
  page: number;
  pageSize: number;
  customerId?: string;
  equipmentId?: string;
  status?: ServiceAgreementStatus;
  search?: string;
}

export interface RenewalsDueFilters {
  companyId: string;
  page: number;
  pageSize: number;
  /** Whole days ahead of today (company-local) to look. 0 means today only. */
  withinDays: number;
}

export interface AgreementInput {
  customerId: string;
  equipmentId?: string;
  planName: string;
  /** Calendar date, `YYYY-MM-DD`. */
  startDate: string;
  /** Calendar date, `YYYY-MM-DD`. Never before `startDate`. */
  endDate: string;
  visitsIncluded: number;
  /** Minor units of `currency`, as a digit string (BigInt in the database). */
  priceMinor: string;
  currency: string;
  billingCycle: ServiceAgreementBillingCycle;
  autoRenew?: boolean;
  notes?: string;
}

/**
 * On update every field is optional. `null` clears `equipmentId` or `notes`;
 * `undefined` leaves the column alone.
 */
export type AgreementUpdateInput = Partial<
  Omit<AgreementInput, "equipmentId" | "notes">
> & {
  equipmentId?: string | null;
  notes?: string | null;
  status?: ServiceAgreementStatus;
};

function toDate(value: string | undefined) {
  return value === undefined ? undefined : new Date(value);
}

/** Same three states as equipment: a blank string is "not provided". */
function cleanNotes(value: string | null | undefined) {
  if (value === null) return null;
  return value?.trim() || undefined;
}

// companyId and deletedAt are deliberately not selected.
function agreementSelect() {
  return {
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
    // Composite FKs include companyId, so none of these can resolve to
    // another company's row. Selected here so a list never queries per row.
    customer: { select: { firstName: true, lastName: true } },
    equipment: { select: { make: true, model: true } },
    _count: { select: { visits: true } },
  } as const;
}

function present<
  T extends {
    startDate: Date;
    endDate: Date;
    priceMinor: bigint;
    visitsIncluded: number;
    customer: { firstName: string; lastName: string };
    equipment: { make: string; model: string } | null;
    _count: { visits: number };
  },
>(row: T) {
  const {
    customer,
    equipment,
    _count,
    startDate,
    endDate,
    priceMinor,
    ...agreement
  } = row;
  return {
    ...agreement,
    startDate: startDate.toISOString().slice(0, 10),
    endDate: endDate.toISOString().slice(0, 10),
    priceMinor: priceMinor.toString(),
    visitsUsed: _count.visits,
    // Deliberately not clamped: a negative value means over-consumption.
    visitsRemaining: agreement.visitsIncluded - _count.visits,
    customerName: `${customer.firstName} ${customer.lastName}`.trim(),
    equipmentMake: equipment?.make ?? null,
    equipmentModel: equipment?.model ?? null,
  };
}

function agreementNotFound(): AppError {
  return new AppError("RESOURCE_NOT_FOUND", "Agreement not found", 404);
}

function assertDateOrder(startDate: Date, endDate: Date) {
  if (endDate < startDate) {
    throw new AppError(
      "VALIDATION_FAILED",
      "endDate must be on or after startDate",
      422,
    );
  }
}

/**
 * The database only guarantees that the customer and the unit each belong to
 * this company. That the unit belongs to *that customer* is enforced here.
 * Missing and other-tenant IDs get the same 422, so existence never leaks.
 */
async function assertCustomerAndEquipment(
  companyId: string,
  customerId: string,
  equipmentId: string | null,
) {
  const customer = await prisma.customer.findFirst({
    where: { companyId, id: customerId, status: "ACTIVE" },
    select: { id: true },
  });
  if (!customer) {
    throw new AppError("AGREEMENT_INVALID_CUSTOMER", "Customer not found", 422);
  }
  if (equipmentId === null) return;

  const equipment = await prisma.equipment.findFirst({
    where: { companyId, id: equipmentId, deletedAt: null },
    select: { customerId: true },
  });
  if (!equipment) {
    throw new AppError(
      "AGREEMENT_INVALID_EQUIPMENT",
      "Equipment not found",
      422,
    );
  }
  if (equipment.customerId !== customerId) {
    throw new AppError(
      "AGREEMENT_EQUIPMENT_CUSTOMER_MISMATCH",
      "Equipment does not belong to this customer",
      422,
    );
  }
}

export async function listAgreements(filters: AgreementFilters) {
  const where = {
    companyId: filters.companyId,
    deletedAt: null,
    ...(filters.customerId ? { customerId: filters.customerId } : {}),
    ...(filters.equipmentId ? { equipmentId: filters.equipmentId } : {}),
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.search
      ? {
          planName: {
            contains: filters.search,
            mode: "insensitive" as const,
          },
        }
      : {}),
  };
  const skip = (filters.page - 1) * filters.pageSize;
  const [rows, total] = await prisma.$transaction([
    prisma.serviceAgreement.findMany({
      where,
      select: agreementSelect(),
      // id is the tie-breaker so pages stay stable when createdAt collides.
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip,
      take: filters.pageSize,
    }),
    prisma.serviceAgreement.count({ where }),
  ]);

  return {
    items: rows.map(present),
    meta: {
      page: filters.page,
      pageSize: filters.pageSize,
      total,
      pageCount: Math.ceil(total / filters.pageSize),
    },
  };
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Surfacing only: active agreements whose term ends on or before
 * `today + withinDays`, most overdue first. Nothing is flipped to EXPIRED and
 * nothing is sent; an overdue ACTIVE agreement stays ACTIVE until staff act.
 *
 * Terms are calendar dates (`@db.Date`, read back as UTC midnight), so "today"
 * is the company's local date expressed the same way. Both sides of every
 * comparison are then UTC-midnight instants and the day arithmetic is exact.
 */
export async function listRenewalsDue(filters: RenewalsDueFilters) {
  const timezone = await getCompanyTimezone(filters.companyId);
  const today = new Date(todayInTimezone(timezone));
  const lastDay = new Date(today.getTime() + filters.withinDays * MS_PER_DAY);

  const where = {
    companyId: filters.companyId,
    deletedAt: null,
    status: "ACTIVE" as const,
    endDate: { lte: lastDay },
    // Archiving a customer sets status ARCHIVED (and deletedAt) together.
    // The composite FK keeps the customer in this company.
    customer: { status: "ACTIVE" as const },
  };
  const skip = (filters.page - 1) * filters.pageSize;
  const [rows, total] = await prisma.$transaction([
    prisma.serviceAgreement.findMany({
      where,
      select: agreementSelect(),
      // Most overdue first. createdAt then id keep pages stable on ties.
      orderBy: [{ endDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      skip,
      take: filters.pageSize,
    }),
    prisma.serviceAgreement.count({ where }),
  ]);

  return {
    items: rows.map((row) => ({
      ...present(row),
      // Negative when the term has already ended.
      daysUntilRenewal: (row.endDate.getTime() - today.getTime()) / MS_PER_DAY,
    })),
    meta: {
      page: filters.page,
      pageSize: filters.pageSize,
      total,
      pageCount: Math.ceil(total / filters.pageSize),
    },
  };
}

export async function getAgreement(companyId: string, agreementId: string) {
  const agreement = await prisma.serviceAgreement.findFirst({
    where: { companyId, id: agreementId, deletedAt: null },
    select: agreementSelect(),
  });
  if (!agreement) {
    throw agreementNotFound();
  }
  return present(agreement);
}

export async function createAgreement(
  companyId: string,
  input: AgreementInput,
) {
  const startDate = new Date(input.startDate);
  const endDate = new Date(input.endDate);
  assertDateOrder(startDate, endDate);
  await assertCustomerAndEquipment(
    companyId,
    input.customerId,
    input.equipmentId ?? null,
  );

  const created = await prisma.serviceAgreement.create({
    data: {
      companyId,
      customerId: input.customerId,
      equipmentId: input.equipmentId,
      planName: input.planName,
      startDate,
      endDate,
      visitsIncluded: input.visitsIncluded,
      priceMinor: BigInt(input.priceMinor),
      currency: input.currency,
      billingCycle: input.billingCycle,
      autoRenew: input.autoRenew,
      notes: cleanNotes(input.notes),
    },
    select: agreementSelect(),
  });

  return present(created);
}

export async function updateAgreement(
  companyId: string,
  agreementId: string,
  input: AgreementUpdateInput,
) {
  const existing = await prisma.serviceAgreement.findFirst({
    where: { companyId, id: agreementId, deletedAt: null },
    select: {
      customerId: true,
      equipmentId: true,
      startDate: true,
      endDate: true,
    },
  });
  if (!existing) {
    throw agreementNotFound();
  }

  assertDateOrder(
    toDate(input.startDate) ?? existing.startDate,
    toDate(input.endDate) ?? existing.endDate,
  );

  // Re-check the effective pair only when a link is being set. Clearing the
  // unit or editing other fields (e.g. cancelling) must still work after the
  // customer is archived or the unit is soft-deleted.
  if (input.customerId !== undefined || typeof input.equipmentId === "string") {
    await assertCustomerAndEquipment(
      companyId,
      input.customerId ?? existing.customerId,
      input.equipmentId === undefined
        ? existing.equipmentId
        : input.equipmentId,
    );
  }

  // deletedAt is repeated so a concurrent soft delete still ends in 404.
  const result = await prisma.serviceAgreement.updateMany({
    where: { companyId, id: agreementId, deletedAt: null },
    data: {
      customerId: input.customerId,
      equipmentId: input.equipmentId,
      planName: input.planName,
      status: input.status,
      startDate: toDate(input.startDate),
      endDate: toDate(input.endDate),
      visitsIncluded: input.visitsIncluded,
      priceMinor:
        input.priceMinor === undefined ? undefined : BigInt(input.priceMinor),
      currency: input.currency,
      billingCycle: input.billingCycle,
      autoRenew: input.autoRenew,
      notes: cleanNotes(input.notes),
    },
  });
  if (result.count !== 1) {
    throw agreementNotFound();
  }

  return getAgreement(companyId, agreementId);
}

/** Soft delete only: the agreement and its visit rows are kept. */
export async function deleteAgreement(companyId: string, agreementId: string) {
  const result = await prisma.serviceAgreement.updateMany({
    where: { companyId, id: agreementId, deletedAt: null },
    data: { deletedAt: new Date() },
  });
  if (result.count !== 1) {
    throw agreementNotFound();
  }
}
