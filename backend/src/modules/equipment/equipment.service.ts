import { AppError } from "../../common/errors.js";
import { prisma } from "../../db/prisma.js";

export interface EquipmentFilters {
  companyId: string;
  page: number;
  pageSize: number;
  customerId?: string;
  serviceAddressId?: string;
  search?: string;
}

export interface EquipmentInput {
  customerId: string;
  serviceAddressId: string;
  type: string;
  make: string;
  model: string;
  serialNumber?: string;
  /** Calendar date, `YYYY-MM-DD` (the column is a SQL DATE, not a timestamp). */
  installDate?: string;
  /** Private storage object key. Never a URL — enforced in the routes schema. */
  nameplatePhotoKey?: string;
  notes?: string;
}

function cleanOptional(value: string | undefined): string | undefined {
  const cleaned = value?.trim();
  return cleaned || undefined;
}

/**
 * Cleaning rules for the optional columns, shared by create and update.
 * `undefined` means "not provided": Prisma leaves the column untouched on
 * update and uses the column default (NULL) on create. As with customers,
 * an optional field cannot be cleared through PATCH.
 */
function optionalFields(input: Partial<EquipmentInput>) {
  return {
    serialNumber: cleanOptional(input.serialNumber),
    installDate: input.installDate ? new Date(input.installDate) : undefined,
    nameplatePhotoKey: cleanOptional(input.nameplatePhotoKey),
    notes: cleanOptional(input.notes),
  };
}

// companyId and deletedAt are deliberately not selected: callers already
// know their company, and soft-deleted rows are never returned.
function equipmentSelect() {
  return {
    id: true,
    customerId: true,
    serviceAddressId: true,
    type: true,
    make: true,
    model: true,
    serialNumber: true,
    installDate: true,
    nameplatePhotoKey: true,
    notes: true,
    createdAt: true,
    updatedAt: true,
  } as const;
}

/**
 * `installDate` is a SQL DATE. Prisma hands it back as a Date at UTC
 * midnight; return it as the same `YYYY-MM-DD` string the API accepts so a
 * client never has to reason about time zones for a calendar date.
 */
function present<T extends { installDate: Date | null }>(row: T) {
  return {
    ...row,
    installDate: row.installDate
      ? row.installDate.toISOString().slice(0, 10)
      : null,
  };
}

function equipmentNotFound(): AppError {
  return new AppError("RESOURCE_NOT_FOUND", "Equipment not found", 404);
}

/**
 * The database only guarantees that the customer and the service address
 * each belong to this company (composite FKs). It does NOT guarantee that
 * the address belongs to *that customer*, so customer A's unit could be
 * filed under customer B's address in the same company. This is the only
 * place that rule is enforced.
 *
 * A customer or address that does not exist in this company is rejected
 * with the same 422 whether it is missing or belongs to another tenant, so
 * the response never reveals whether an ID exists elsewhere.
 */
async function assertAddressBelongsToCustomer(
  companyId: string,
  customerId: string,
  serviceAddressId: string,
) {
  const customer = await prisma.customer.findFirst({
    where: { companyId, id: customerId, status: "ACTIVE" },
    select: { id: true },
  });
  if (!customer) {
    throw new AppError("EQUIPMENT_INVALID_CUSTOMER", "Customer not found", 422);
  }

  const address = await prisma.serviceAddress.findFirst({
    where: { companyId, id: serviceAddressId },
    select: { customerId: true },
  });
  if (!address) {
    throw new AppError(
      "EQUIPMENT_INVALID_ADDRESS",
      "Service address not found",
      422,
    );
  }
  if (address.customerId !== customerId) {
    throw new AppError(
      "EQUIPMENT_ADDRESS_CUSTOMER_MISMATCH",
      "Service address does not belong to this customer",
      422,
    );
  }
}

export async function listEquipment(filters: EquipmentFilters) {
  const where = {
    companyId: filters.companyId,
    deletedAt: null,
    ...(filters.customerId ? { customerId: filters.customerId } : {}),
    ...(filters.serviceAddressId
      ? { serviceAddressId: filters.serviceAddressId }
      : {}),
    ...(filters.search
      ? {
          OR: [
            {
              type: { contains: filters.search, mode: "insensitive" as const },
            },
            {
              make: { contains: filters.search, mode: "insensitive" as const },
            },
            {
              model: { contains: filters.search, mode: "insensitive" as const },
            },
            {
              serialNumber: {
                contains: filters.search,
                mode: "insensitive" as const,
              },
            },
          ],
        }
      : {}),
  };
  const skip = (filters.page - 1) * filters.pageSize;
  const [rows, total] = await prisma.$transaction([
    prisma.equipment.findMany({
      where,
      select: equipmentSelect(),
      // id is the tie-breaker so pages stay stable when createdAt collides.
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip,
      take: filters.pageSize,
    }),
    prisma.equipment.count({ where }),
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

export async function getEquipment(companyId: string, equipmentId: string) {
  const equipment = await prisma.equipment.findFirst({
    where: { companyId, id: equipmentId, deletedAt: null },
    select: equipmentSelect(),
  });

  if (!equipment) {
    throw equipmentNotFound();
  }

  return present(equipment);
}

export async function createEquipment(
  companyId: string,
  input: EquipmentInput,
) {
  await assertAddressBelongsToCustomer(
    companyId,
    input.customerId,
    input.serviceAddressId,
  );

  const created = await prisma.equipment.create({
    data: {
      companyId,
      customerId: input.customerId,
      serviceAddressId: input.serviceAddressId,
      type: input.type.trim(),
      make: input.make.trim(),
      model: input.model.trim(),
      ...optionalFields(input),
    },
    select: equipmentSelect(),
  });

  return present(created);
}

export async function updateEquipment(
  companyId: string,
  equipmentId: string,
  input: Partial<EquipmentInput>,
) {
  const existing = await prisma.equipment.findFirst({
    where: { companyId, id: equipmentId, deletedAt: null },
    select: { customerId: true, serviceAddressId: true },
  });
  if (!existing) {
    throw equipmentNotFound();
  }

  // Re-check the customer/address pairing whenever either side changes,
  // using the effective pair (new value if given, else the stored one).
  if (input.customerId !== undefined || input.serviceAddressId !== undefined) {
    await assertAddressBelongsToCustomer(
      companyId,
      input.customerId ?? existing.customerId,
      input.serviceAddressId ?? existing.serviceAddressId,
    );
  }

  // The deletedAt filter is repeated on the write so a unit soft-deleted
  // between the read above and this write still ends in a 404, not an edit
  // of a deleted row.
  const result = await prisma.equipment.updateMany({
    where: { companyId, id: equipmentId, deletedAt: null },
    data: {
      customerId: input.customerId,
      serviceAddressId: input.serviceAddressId,
      type: input.type?.trim(),
      make: input.make?.trim(),
      model: input.model?.trim(),
      ...optionalFields(input),
    },
  });

  if (result.count !== 1) {
    throw equipmentNotFound();
  }

  return getEquipment(companyId, equipmentId);
}

/** Soft delete only: the row is kept, `deletedAt` hides it from every read. */
export async function deleteEquipment(companyId: string, equipmentId: string) {
  const result = await prisma.equipment.updateMany({
    where: { companyId, id: equipmentId, deletedAt: null },
    data: { deletedAt: new Date() },
  });

  if (result.count !== 1) {
    throw equipmentNotFound();
  }
}
