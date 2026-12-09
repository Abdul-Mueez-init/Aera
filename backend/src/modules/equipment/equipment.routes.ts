import { Router, type Response } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../../common/auth/auth.middleware.js";
import {
  createEquipment,
  createJobEquipment,
  deleteEquipment,
  getEquipment,
  listEquipment,
  listJobEquipment,
  updateEquipment,
} from "./equipment.service.js";

const router = Router();
const manageEquipment = ["OWNER", "DISPATCHER"] as const;
const readEquipment = ["OWNER", "DISPATCHER", "TECHNICIAN"] as const;

const equipmentSchema = z.object({
  customerId: z.string().uuid(),
  serviceAddressId: z.string().uuid(),
  type: z.string().trim().min(1).max(80),
  make: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(80),
  serialNumber: z.string().trim().max(80).optional(),
  installDate: z.iso.date().optional(),
  // A private storage object key, never a URL: the app reads it through
  // controlled access, so a stored URL would be an unauthenticated link.
  nameplatePhotoKey: z
    .string()
    .trim()
    .max(500)
    .refine(
      (value) => !/^https?:\/\//i.test(value),
      "nameplatePhotoKey must be a storage key, not a URL",
    )
    .optional(),
  notes: z.string().trim().max(2000).optional(),
});

// PATCH: every field is optional, and the four optional columns also accept
// an explicit `null` to clear them. Omitting a key leaves the column alone.
const updateEquipmentSchema = equipmentSchema
  .partial()
  .extend({
    serialNumber: equipmentSchema.shape.serialNumber.nullable(),
    installDate: equipmentSchema.shape.installDate.nullable(),
    nameplatePhotoKey: equipmentSchema.shape.nameplatePhotoKey.nullable(),
    notes: equipmentSchema.shape.notes.nullable(),
  })
  .refine(
    (value) => Object.keys(value).length > 0,
    "At least one equipment field is required",
  );

// Job-scoped create: customer and address come from the job, so they are not
// part of the body. `.strict()` rejects them (and any other unknown key)
// loudly instead of silently ignoring a tampered request.
const jobEquipmentSchema = equipmentSchema
  .omit({ customerId: true, serviceAddressId: true })
  .strict();

const jobParamsSchema = z.object({ jobId: z.string().uuid() });

const listSchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().positive().max(100).default(20),
  customerId: z.string().uuid().optional(),
  serviceAddressId: z.string().uuid().optional(),
  search: z.string().trim().max(100).optional(),
});

const idParamsSchema = z.object({ id: z.string().uuid() });

function sendValidationError(response: Response, error: z.ZodError) {
  response.status(422).json({
    error: {
      code: "VALIDATION_FAILED",
      message: error.issues.map((issue) => issue.message).join(", "),
    },
  });
}

router.get(
  "/",
  requireAuth,
  requireRole(...readEquipment),
  async (request, response) => {
    const parsed = listSchema.safeParse(request.query);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }

    response.status(200).json({
      data: await listEquipment({
        companyId: request.auth!.companyId,
        ...parsed.data,
      }),
    });
  },
);

router.post(
  "/",
  requireAuth,
  requireRole(...manageEquipment),
  async (request, response) => {
    const parsed = equipmentSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }

    response.status(201).json({
      data: await createEquipment(request.auth!.companyId, parsed.data),
    });
  },
);

router.get(
  "/:id",
  requireAuth,
  requireRole(...readEquipment),
  async (request, response) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) {
      sendValidationError(response, params.error);
      return;
    }

    response.status(200).json({
      data: await getEquipment(request.auth!.companyId, params.data.id),
    });
  },
);

router.patch(
  "/:id",
  requireAuth,
  requireRole(...manageEquipment),
  async (request, response) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) {
      sendValidationError(response, params.error);
      return;
    }
    const parsed = updateEquipmentSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }

    response.status(200).json({
      data: await updateEquipment(
        request.auth!.companyId,
        params.data.id,
        parsed.data,
      ),
    });
  },
);

router.delete(
  "/:id",
  requireAuth,
  requireRole(...manageEquipment),
  async (request, response) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) {
      sendValidationError(response, params.error);
      return;
    }

    await deleteEquipment(request.auth!.companyId, params.data.id);
    response.status(204).send();
  },
);

// Job-scoped routes, mounted under /api/v1/jobs in app.ts. Every role may
// reach them; `listJobEquipment` / `createJobEquipment` decide per job
// (technicians only on their own assigned jobs, otherwise 404). The office
// /equipment write roles above are deliberately unchanged.
const jobEquipmentRouter = Router();

jobEquipmentRouter.get(
  "/:jobId/equipment",
  requireAuth,
  requireRole(...readEquipment),
  async (request, response) => {
    const params = jobParamsSchema.safeParse(request.params);
    if (!params.success) {
      sendValidationError(response, params.error);
      return;
    }

    response.status(200).json({
      data: await listJobEquipment(request.auth!, params.data.jobId),
    });
  },
);

jobEquipmentRouter.post(
  "/:jobId/equipment",
  requireAuth,
  requireRole(...readEquipment),
  async (request, response) => {
    const params = jobParamsSchema.safeParse(request.params);
    if (!params.success) {
      sendValidationError(response, params.error);
      return;
    }
    const parsed = jobEquipmentSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }

    response.status(201).json({
      data: await createJobEquipment(
        request.auth!,
        params.data.jobId,
        parsed.data,
      ),
    });
  },
);

export { router as equipmentRouter, jobEquipmentRouter };
