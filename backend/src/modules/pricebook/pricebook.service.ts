import { AppError } from "../../common/errors.js";
import { prisma } from "../../db/prisma.js";
import type { Prisma } from "../../generated/prisma/index.js";

/** The starter prices are US prices, so only these companies receive them. */
const STARTER_CURRENCY = "USD";
const SORT_STEP = 10;

/** Starting points for an owner to edit, in US cents. Display order. */
const STARTER_ITEMS = [
  {
    name: "Diagnostic visit",
    category: "Service calls",
    unitPriceMinor: 8900n,
  },
  { name: "AC tune-up", category: "Maintenance", unitPriceMinor: 9900n },
  { name: "Furnace tune-up", category: "Maintenance", unitPriceMinor: 9900n },
  {
    name: "Capacitor replacement",
    category: "Repairs",
    unitPriceMinor: 22500n,
  },
  {
    name: "Contactor replacement",
    category: "Repairs",
    unitPriceMinor: 25000n,
  },
  {
    name: "Hard start kit installation",
    category: "Repairs",
    unitPriceMinor: 27500n,
  },
  {
    name: "Refrigerant R-410A (per lb)",
    category: "Refrigerant",
    unitPriceMinor: 9500n,
  },
  {
    name: "Refrigerant leak search",
    category: "Refrigerant",
    unitPriceMinor: 25000n,
  },
  {
    name: "Condensate drain line clearing",
    category: "Repairs",
    unitPriceMinor: 15000n,
  },
  {
    name: "Condenser fan motor replacement",
    category: "Repairs",
    unitPriceMinor: 65000n,
  },
  {
    name: "Blower motor replacement",
    category: "Repairs",
    unitPriceMinor: 85000n,
  },
  {
    name: "Thermostat replacement",
    category: "Repairs",
    unitPriceMinor: 25000n,
  },
  { name: "Igniter replacement", category: "Repairs", unitPriceMinor: 27500n },
  {
    name: "Flame sensor cleaning",
    category: "Repairs",
    unitPriceMinor: 12500n,
  },
  { name: "Air filter replacement", category: "Parts", unitPriceMinor: 4500n },
] as const;

/**
 * Adds the starter items to a company at most once, ever.
 *
 * Does nothing unless the company has finished onboarding (the currency is
 * chosen there), uses USD and has not been seeded. The conditional update
 * claims the company and locks its row, so concurrent callers cannot both
 * insert. Must run in a transaction so a failed insert releases the claim.
 */
export async function seedStarterPricebook(
  tx: Prisma.TransactionClient,
  companyId: string,
): Promise<void> {
  const claimed = await tx.company.updateMany({
    where: {
      id: companyId,
      pricebookSeededAt: null,
      onboardingCompletedAt: { not: null },
      defaultCurrency: STARTER_CURRENCY,
    },
    data: { pricebookSeededAt: new Date() },
  });
  if (claimed.count !== 1) return;

  await tx.pricebookItem.createMany({
    data: STARTER_ITEMS.map((item, index) => ({
      companyId,
      ...item,
      sortOrder: (index + 1) * SORT_STEP,
    })),
  });
}

export interface PricebookItemInput {
  name: string;
  description?: string | null;
  unitPriceMinor: bigint;
  category?: string | null;
  isActive?: boolean;
  sortOrder?: number;
}

// companyId and deletedAt are deliberately not selected.
const itemSelect = {
  id: true,
  name: true,
  description: true,
  unitPriceMinor: true,
  category: true,
  isActive: true,
  sortOrder: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.PricebookItemSelect;

type ItemRow = Prisma.PricebookItemGetPayload<{ select: typeof itemSelect }>;

/** Money goes over the wire as a string, always beside its currency. */
function present(row: ItemRow, currency: string) {
  return {
    ...row,
    unitPriceMinor: row.unitPriceMinor.toString(),
    currency,
  };
}

/** `undefined` leaves a column alone; `null` or a blank string clears it. */
function optionalText(value: string | null | undefined) {
  return value === undefined ? undefined : value?.trim() || null;
}

function itemNotFound(): AppError {
  return new AppError("RESOURCE_NOT_FOUND", "Pricebook item not found", 404);
}

async function loadCompany(companyId: string) {
  return prisma.company.findUniqueOrThrow({
    where: { id: companyId },
    select: { defaultCurrency: true, pricebookSeededAt: true },
  });
}

export async function listPricebook(
  companyId: string,
  page: number,
  pageSize: number,
) {
  const company = await loadCompany(companyId);
  // Companies onboarded before the pricebook existed are seeded here.
  if (company.pricebookSeededAt === null) {
    await prisma.$transaction((tx) => seedStarterPricebook(tx, companyId));
  }

  const where = { companyId, deletedAt: null };
  const [rows, total] = await prisma.$transaction([
    prisma.pricebookItem.findMany({
      where,
      select: itemSelect,
      orderBy: [
        { isActive: "desc" },
        { sortOrder: "asc" },
        { name: "asc" },
        { id: "asc" },
      ],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.pricebookItem.count({ where }),
  ]);

  return {
    items: rows.map((row) => present(row, company.defaultCurrency)),
    meta: { page, pageSize, total, pageCount: Math.ceil(total / pageSize) },
  };
}

export async function createPricebookItem(
  companyId: string,
  input: PricebookItemInput,
) {
  const company = await loadCompany(companyId);

  // A new item goes last unless the caller places it. Two concurrent creates
  // may tie, which is harmless: the list breaks ties by name and id.
  let sortOrder = input.sortOrder;
  if (sortOrder === undefined) {
    const last = await prisma.pricebookItem.aggregate({
      where: { companyId, deletedAt: null },
      _max: { sortOrder: true },
    });
    sortOrder = (last._max.sortOrder ?? 0) + SORT_STEP;
  }

  const created = await prisma.pricebookItem.create({
    data: {
      companyId,
      name: input.name,
      description: optionalText(input.description),
      unitPriceMinor: input.unitPriceMinor,
      category: optionalText(input.category),
      isActive: input.isActive,
      sortOrder,
    },
    select: itemSelect,
  });
  return present(created, company.defaultCurrency);
}

export async function updatePricebookItem(
  companyId: string,
  itemId: string,
  input: Partial<PricebookItemInput>,
) {
  const result = await prisma.pricebookItem.updateMany({
    where: { id: itemId, companyId, deletedAt: null },
    data: {
      name: input.name,
      description: optionalText(input.description),
      unitPriceMinor: input.unitPriceMinor,
      category: optionalText(input.category),
      isActive: input.isActive,
      sortOrder: input.sortOrder,
    },
  });
  if (result.count !== 1) throw itemNotFound();

  const [company, item] = await Promise.all([
    loadCompany(companyId),
    prisma.pricebookItem.findFirst({
      where: { id: itemId, companyId, deletedAt: null },
      select: itemSelect,
    }),
  ]);
  if (!item) throw itemNotFound();
  return present(item, company.defaultCurrency);
}

/** Soft delete only: the row is kept and hidden from every read. */
export async function deletePricebookItem(companyId: string, itemId: string) {
  const result = await prisma.pricebookItem.updateMany({
    where: { id: itemId, companyId, deletedAt: null },
    data: { deletedAt: new Date() },
  });
  if (result.count !== 1) throw itemNotFound();
}
