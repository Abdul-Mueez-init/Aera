import type { AuthContext } from "../../common/auth/auth.types.js";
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

/**
 * The optional columns. On update, `null` clears the column and `undefined`
 * means "not provided" (the column is left untouched). Create never needs
 * `null` — the column default is already NULL — but accepts it harmlessly.
 */
export interface OptionalEquipmentFields {
  serialNumber?: string | null;
  /** Calendar date, `YYYY-MM-DD`. */
  installDate?: string | null;
  nameplatePhotoKey?: string | null;
  notes?: string | null;
}

export type EquipmentUpdateInput = Partial<
  Omit<EquipmentInput, keyof OptionalEquipmentFields>
> &
  OptionalEquipmentFields;

/** A unit created from a job: customer and address come from the job. */
export type JobEquipmentInput = Omit<
  EquipmentInput,
  "customerId" | "serviceAddressId"
>;

function cleanOptional(value: string | undefined): string | undefined {
  const cleaned = value?.trim();
  return cleaned || undefined;
}

/** `null` is an explicit "clear"; anything else follows `cleanOptional`. */
function cleanClearable(value: string | null | undefined) {
  return value === null ? null : cleanOptional(value);
}

/**
 * Cleaning rules for the optional columns, shared by create and update.
 *
 * Three states per field: `undefined` = not provided (Prisma leaves the
 * column untouched on update, and uses the default NULL on create); `null` =
 * clear the column; a string = set it. A blank string (`""` or whitespace)
 * is treated as not provided, NOT as a clear — clients that mean "clear"
 * must send `null`.
 */
function optionalFields(input: OptionalEquipmentFields) {
  return {
    serialNumber: cleanClearable(input.serialNumber),
    installDate:
      input.installDate === null
        ? null
        : input.installDate
          ? new Date(input.installDate)
          : undefined,
    nameplatePhotoKey: cleanClearable(input.nameplatePhotoKey),
    notes: cleanClearable(input.notes),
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
    // Display fields only. Both relations are composite FKs that include
    // companyId, so they can never resolve to another company's row.
    customer: { select: { firstName: true, lastName: true } },
    serviceAddress: { select: { label: true } },
  } as const;
}

/**
 * `installDate` is a SQL DATE. Prisma hands it back as a Date at UTC
 * midnight; return it as the same `YYYY-MM-DD` string the API accepts so a
 * client never has to reason about time zones for a calendar date.
 *
 * The joined customer and address are flattened to `customerName` and
 * `serviceAddressLabel`; the nested rows are not exposed.
 */
function present<
  T extends {
    installDate: Date | null;
    customer: { firstName: string; lastName: string };
    serviceAddress: { label: string };
  },
>(row: T) {
  const { customer, serviceAddress, installDate, ...unit } = row;
  return {
    ...unit,
    installDate: installDate ? installDate.toISOString().slice(0, 10) : null,
    customerName: `${customer.firstName} ${customer.lastName}`.trim(),
    serviceAddressLabel: serviceAddress.label,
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
  input: EquipmentUpdateInput,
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

/**
 * Job-scoped access. A job is visible here to OWNER/DISPATCHER of its
 * company, and to a technician only while assigned to it. A job that does
 * not exist, belongs to another company, or is not this technician's all
 * produce the same 404, so the response never reveals which it was.
 */
async function loadJobForEquipment(auth: AuthContext, jobId: string) {
  const job = await prisma.job.findFirst({
    where: { id: jobId, companyId: auth.companyId },
    select: {
      id: true,
      customerId: true,
      serviceAddressId: true,
      assignedTechnicianId: true,
    },
  });

  if (
    !job ||
    (auth.role === "TECHNICIAN" && job.assignedTechnicianId !== auth.userId)
  ) {
    throw new AppError("RESOURCE_NOT_FOUND", "Job not found", 404);
  }

  return job;
}

/** Units at the job's service address (bounded to one page of 100). */
export async function listJobEquipment(auth: AuthContext, jobId: string) {
  const job = await loadJobForEquipment(auth, jobId);

  return listEquipment({
    companyId: auth.companyId,
    page: 1,
    pageSize: 100,
    serviceAddressId: job.serviceAddressId,
  });
}

/**
 * Creates a unit for the job's customer and service address, both read from
 * the job row — never from the request. The 1.2 `createEquipment` path is
 * reused so the customer/address rule stays in one place.
 *
 * The nameplate photo key must be a photo already confirmed on THIS job.
 * That is stricter than the office endpoint (which accepts any non-URL key)
 * on purpose: a field user must not be able to attach another job's, or
 * another company's, storage object to a unit.
 */
export async function createJobEquipment(
  auth: AuthContext,
  jobId: string,
  input: JobEquipmentInput,
) {
  const job = await loadJobForEquipment(auth, jobId);

  if (input.nameplatePhotoKey) {
    const photo = await prisma.jobPhoto.findFirst({
      where: {
        companyId: auth.companyId,
        jobId: job.id,
        objectKey: input.nameplatePhotoKey,
      },
      select: { id: true },
    });
    if (!photo) {
      throw new AppError(
        "EQUIPMENT_INVALID_PHOTO",
        "Nameplate photo must be a photo uploaded to this job",
        422,
      );
    }
  }

  return createEquipment(auth.companyId, {
    ...input,
    customerId: job.customerId,
    serviceAddressId: job.serviceAddressId,
  });
}
