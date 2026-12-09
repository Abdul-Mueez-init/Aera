import { Router, type Response } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../../common/auth/auth.middleware.js";
import {
  createEquipment,
  deleteEquipment,
  getEquipment,
  listEquipment,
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

const updateEquipmentSchema = equipmentSchema
  .partial()
  .refine(
    (value) => Object.keys(value).length > 0,
    "At least one equipment field is required",
  );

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

export { router as equipmentRouter };
