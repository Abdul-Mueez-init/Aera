import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../../common/auth/auth.middleware.js";
import { AppError } from "../../common/errors.js";
import {
  createPricebookItem,
  deletePricebookItem,
  listPricebook,
  updatePricebookItem,
} from "./pricebook.service.js";

const router = Router();
// Technicians never see pricing, so they appear in neither list.
const readPricebook = ["OWNER", "DISPATCHER"] as const;
const writePricebook = ["OWNER"] as const;

/** $1,000,000.00 for one line: far above any residential HVAC item. */
const MAX_UNIT_PRICE_MINOR = 100_000_000n;

const unitPriceMinorSchema = z
  .string()
  .regex(/^\d{1,9}$/, "unitPriceMinor must be a string of digits")
  .transform((value) => BigInt(value))
  .refine(
    (value) => value <= MAX_UNIT_PRICE_MINOR,
    `unitPriceMinor must be at most ${MAX_UNIT_PRICE_MINOR}`,
  );

// Strict: a client sending `currency` or `companyId` is told, not ignored.
const createSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(1000).nullable().optional(),
    unitPriceMinor: unitPriceMinorSchema,
    category: z.string().trim().max(60).nullable().optional(),
    isActive: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(1_000_000).optional(),
  })
  .strict();

const updateSchema = createSchema
  .partial()
  .refine(
    (value) => Object.keys(value).length > 0,
    "At least one pricebook field is required",
  );

const listSchema = z.object({
  page: z.coerce.number().int().positive().max(10_000).default(1),
  pageSize: z.coerce.number().int().positive().max(100).default(50),
});

const paramsSchema = z.object({ id: z.string().uuid() });

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new AppError(
      "VALIDATION_FAILED",
      parsed.error.issues.map((issue) => issue.message).join(", "),
      422,
    );
  }
  return parsed.data;
}

router.get(
  "/",
  requireAuth,
  requireRole(...readPricebook),
  async (request, response) => {
    const { page, pageSize } = parse(listSchema, request.query);
    response.status(200).json({
      data: await listPricebook(request.auth!.companyId, page, pageSize),
    });
  },
);

router.post(
  "/",
  requireAuth,
  requireRole(...writePricebook),
  async (request, response) => {
    const input = parse(createSchema, request.body);
    response.status(201).json({
      data: await createPricebookItem(request.auth!.companyId, input),
    });
  },
);

router.patch(
  "/:id",
  requireAuth,
  requireRole(...writePricebook),
  async (request, response) => {
    const { id } = parse(paramsSchema, request.params);
    const input = parse(updateSchema, request.body);
    response.status(200).json({
      data: await updatePricebookItem(request.auth!.companyId, id, input),
    });
  },
);

router.delete(
  "/:id",
  requireAuth,
  requireRole(...writePricebook),
  async (request, response) => {
    const { id } = parse(paramsSchema, request.params);
    await deletePricebookItem(request.auth!.companyId, id);
    response.status(204).send();
  },
);

export { router as pricebookRouter };
