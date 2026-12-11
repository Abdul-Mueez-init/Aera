import { Router, type Response } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../../common/auth/auth.middleware.js";
import type { AuthContext } from "../../common/auth/auth.types.js";
import {
  createAgreement,
  deleteAgreement,
  getAgreement,
  listAgreements,
  listRenewalsDue,
  updateAgreement,
} from "./agreement.service.js";

const router = Router();
const manageAgreements = ["OWNER", "DISPATCHER"] as const;
const readAgreements = ["OWNER", "DISPATCHER", "TECHNICIAN"] as const;

const statuses = ["ACTIVE", "EXPIRED", "CANCELLED"] as const;
const billingCycles = ["MONTHLY", "QUARTERLY", "ANNUAL", "ONE_TIME"] as const;
// visitsIncluded is a Postgres INTEGER; anything wider would 500 on write.
const MAX_INT32 = 2_147_483_647;

const agreementSchema = z.object({
  customerId: z.string().uuid(),
  equipmentId: z.string().uuid().optional(),
  planName: z.string().trim().min(1).max(120),
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  visitsIncluded: z.number().int().nonnegative().max(MAX_INT32),
  // At most 18 digits, so the value always fits the BIGINT column.
  priceMinor: z
    .string()
    .regex(/^\d{1,18}$/, "priceMinor must be a string of up to 18 digits"),
  currency: z
    .string()
    .regex(/^[A-Za-z]{3}$/, "currency must be a 3-letter code")
    .transform((value) => value.toUpperCase()),
  billingCycle: z.enum(billingCycles),
  autoRenew: z.boolean().optional(),
  notes: z.string().trim().max(2000).optional(),
});

// PATCH: every field is optional; equipmentId and notes also accept an
// explicit `null` to clear them. Omitting a key leaves the column alone.
const updateAgreementSchema = agreementSchema
  .partial()
  .extend({
    equipmentId: agreementSchema.shape.equipmentId.nullable(),
    notes: agreementSchema.shape.notes.nullable(),
    status: z.enum(statuses).optional(),
  })
  .refine(
    (value) => Object.keys(value).length > 0,
    "At least one agreement field is required",
  );

const listSchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().positive().max(100).default(20),
  customerId: z.string().uuid().optional(),
  equipmentId: z.string().uuid().optional(),
  status: z.enum(statuses).optional(),
  search: z.string().trim().max(100).optional(),
});

const DEFAULT_RENEWAL_WINDOW_DAYS = 30;
const MAX_RENEWAL_WINDOW_DAYS = 365;
const WITHIN_DAYS_MESSAGE = `withinDays must be a whole number from 0 to ${MAX_RENEWAL_WINDOW_DAYS}`;

const renewalsDueSchema = listSchema
  .pick({ page: true, pageSize: true })
  .extend({
    // Digits only, on purpose: z.coerce.number() would accept "" as 0 and
    // "1e2" as 100, so a malformed value would silently change the window.
    withinDays: z
      .string()
      .regex(/^\d{1,3}$/, WITHIN_DAYS_MESSAGE)
      .transform(Number)
      .refine((days) => days <= MAX_RENEWAL_WINDOW_DAYS, WITHIN_DAYS_MESSAGE)
      .optional(),
  });

const idParamsSchema = z.object({ id: z.string().uuid() });

// Customer records and plan pricing are office-only (/customers and /invoices
// are closed to technicians). A technician needs to know a plan exists and how
// many visits remain, not who pays what. The role check is an allowlist, so any
// other role gets none of these. Apply it to every route a technician can reach.
function forRole<
  T extends { customerName: string; priceMinor: string; currency: string },
>(role: AuthContext["role"], agreement: T) {
  if (role === "OWNER" || role === "DISPATCHER") return agreement;
  const { customerName, priceMinor, currency, ...rest } = agreement;
  // Destructured only to leave them out.
  void customerName;
  void priceMinor;
  void currency;
  return rest;
}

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
  requireRole(...readAgreements),
  async (request, response) => {
    const parsed = listSchema.safeParse(request.query);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }

    const list = await listAgreements({
      companyId: request.auth!.companyId,
      ...parsed.data,
    });
    response.status(200).json({
      data: {
        ...list,
        items: list.items.map((item) => forRole(request.auth!.role, item)),
      },
    });
  },
);

// Registered before "/:id" so "renewals-due" is never parsed as an ID.
// Office-only: it returns customer names and pricing, which technicians never
// see, so the role gate is manageAgreements and no forRole() strip is needed.
router.get(
  "/renewals-due",
  requireAuth,
  requireRole(...manageAgreements),
  async (request, response) => {
    const parsed = renewalsDueSchema.safeParse(request.query);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }

    const { withinDays, ...paging } = parsed.data;
    response.status(200).json({
      data: await listRenewalsDue({
        companyId: request.auth!.companyId,
        withinDays: withinDays ?? DEFAULT_RENEWAL_WINDOW_DAYS,
        ...paging,
      }),
    });
  },
);

router.post(
  "/",
  requireAuth,
  requireRole(...manageAgreements),
  async (request, response) => {
    const parsed = agreementSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }

    response.status(201).json({
      data: await createAgreement(request.auth!.companyId, parsed.data),
    });
  },
);

router.get(
  "/:id",
  requireAuth,
  requireRole(...readAgreements),
  async (request, response) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) {
      sendValidationError(response, params.error);
      return;
    }

    const agreement = await getAgreement(
      request.auth!.companyId,
      params.data.id,
    );
    response.status(200).json({ data: forRole(request.auth!.role, agreement) });
  },
);

router.patch(
  "/:id",
  requireAuth,
  requireRole(...manageAgreements),
  async (request, response) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) {
      sendValidationError(response, params.error);
      return;
    }
    const parsed = updateAgreementSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }

    response.status(200).json({
      data: await updateAgreement(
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
  requireRole(...manageAgreements),
  async (request, response) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) {
      sendValidationError(response, params.error);
      return;
    }

    await deleteAgreement(request.auth!.companyId, params.data.id);
    response.status(204).send();
  },
);

export { router as agreementRouter };
