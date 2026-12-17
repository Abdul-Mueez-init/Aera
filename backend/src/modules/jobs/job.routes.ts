import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../../common/auth/auth.middleware.js";
import { idempotent } from "../../common/idempotency/idempotency.middleware.js";
import {
  addJobNote,
  addJobPart,
  addJobPhoto,
  assignJob,
  completeJob,
  addJobFinding,
  listJobFindings,
  reviewCompletedJob,
  createJobChangeRequest,
  listJobChangeRequests,
  quoteJobChangeRequest,
  createRepairQuoteFromFindings,
  authorizeJobChangeRequest,
  declineJobChangeRequest,
  withdrawJobChangeRequest,
  createJob,
  getJob,
  getJobHistory,
  listTechnicianToday,
  listJobs,
  presignJobPhoto,
  priceJobChangeRequest,
  priceJobPart,
  transitionJob,
  updateJob,
  type JobStatusValue,
  type NoteVisibilityValue,
} from "./job.service.js";
import { portalStaffRouter } from "../portal/portal-staff.routes.js";
import { env } from "../../config/env.js";
import { overrideStartJob, startJobWithCode } from "./handshake.service.js";
import { handshakeRateLimiter } from "../../common/rateLimit.js";

const router = Router();
const managerRoles = ["OWNER", "DISPATCHER"] as const;
const statuses = [
  "NEW",
  "QUOTING",
  "SCHEDULED",
  "EN_ROUTE",
  "IN_PROGRESS",
  "WAITING_PARTS",
  "COMPLETED",
  "CANCELLED",
] as const;
const priorities = ["LOW", "NORMAL", "HIGH", "URGENT"] as const;
const visibilities = ["INTERNAL", "CUSTOMER"] as const;
const photoKinds = ["BEFORE", "AFTER", "OTHER"] as const;
const jobTypes = [
  "DIAGNOSTIC",
  "REPAIR",
  "INSTALLATION",
  "MAINTENANCE",
  "OTHER",
] as const;

const jobSchema = z.object({
  customerId: z.string().uuid(),
  serviceAddressId: z.string().uuid(),
  serviceType: z.string().trim().min(1).max(120),
  problemDescription: z.string().trim().min(1).max(4000),
  priority: z.enum(priorities).optional(),
  serviceRequestId: z.string().uuid().optional(),
  type: z.enum(jobTypes).optional(),
  // null means "not a callback" and, on update, clears the link.
  callbackOfJobId: z.string().uuid().nullable().optional(),
});
const updateJobSchema = jobSchema
  .partial()
  .refine(
    (value) => Object.keys(value).length > 0,
    "At least one job field is required",
  );
const listSchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().positive().max(100).default(20),
  status: z.enum(statuses).optional(),
  priority: z.enum(priorities).optional(),
});
const assignSchema = z.object({ technicianId: z.string().uuid().nullable() });
const statusSchema = z.object({
  status: z.enum(statuses),
  reason: z.string().trim().max(1000).optional(),
});
const noteSchema = z.object({
  body: z.string().trim().min(1).max(4000),
  visibility: z.enum(visibilities).default("INTERNAL"),
});
const todaySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
const photoSchema = z.object({
  objectKey: z.string().trim().min(1).max(500),
  mimeType: z.string().regex(/^image\/(jpeg|png|webp)$/),
  sizeBytes: z.number().int().positive().max(10_000_000),
  kind: z.enum(photoKinds).default("OTHER"),
  caption: z.string().trim().max(500).optional(),
});
const presignPhotoSchema = z.object({
  mimeType: z.string().regex(/^image\/(jpeg|png|webp)$/),
});
const partSchema = z.object({
  name: z.string().trim().min(1).max(160),
  // JobPart.quantity is Decimal(10,2): reject finer precision here
  // instead of letting Postgres silently round it (which corrupts the
  // part total the invoice is later generated from).
  quantity: z
    .number()
    .positive()
    .max(10_000)
    .refine(
      (value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-9,
      "Quantity must have at most 2 decimal places",
    ),
  // Optional: technicians never type prices (a price they send is accepted
  // and discarded); the office prices afterwards via PATCH.
  unitPriceMinor: z.number().int().nonnegative().max(100_000_000).optional(),
  // Defaults to the company's default currency.
  currency: z
    .string()
    .regex(/^[A-Za-z]{3}$/)
    .optional(),
});
const partPriceSchema = z.object({
  unitPriceMinor: z.number().int().nonnegative().max(100_000_000),
});
const completionSchema = z.object({
  summary: z.string().trim().min(1).max(4000),
  autoInvoice: z.boolean().optional(),
  allowZeroAmountInvoice: z.boolean().optional(),
});
const findingSchema = z.object({
  summary: z.string().trim().min(1).max(4000),
  recommendedWork: z.string().trim().max(4000).optional(),
  equipmentInfo: z.unknown().optional(),
  likelyParts: z.unknown().optional(),
  estimatedLaborMinutes: z.number().int().positive().max(100_000).optional(),
  customerVisible: z.boolean().optional(),
});
const reviewSchema = z.object({
  decision: z.enum(["APPROVED", "CHANGES_REQUESTED"]),
  note: z.string().trim().max(2000).optional(),
});
const changeRequestSchema = z.object({
  reason: z.string().trim().min(1).max(500),
  description: z.string().trim().min(1).max(4000),
  // Optional for the same reason as part prices (see partSchema).
  estimatedPriceMinor: z
    .number()
    .int()
    .nonnegative()
    .max(1_000_000_000)
    .optional(),
  currency: z
    .string()
    .regex(/^[A-Za-z]{3}$/)
    .optional(),
  evidencePhotoIds: z.array(z.string().uuid()).max(20).optional(),
});
const changeRequestPriceSchema = z.object({
  estimatedPriceMinor: z.number().int().nonnegative().max(1_000_000_000),
});
const authorizeSchema = z.object({
  reason: z.string().trim().min(5).max(1000),
});
const startJobSchema = z.object({
  code: z.string().regex(/^\d{6}$/, "Code must be 6 digits"),
});
const overrideStartSchema = z.object({
  reason: z.string().trim().min(5).max(300),
});

// Phase 6 ships dark: completion review and the change-request workflow
// only exist when COMPLETION_REVIEW_ENABLED is on (same 404 contract as
// the portal feature flags).
function completionReviewEnabled(
  _request: Request,
  response: Response,
  next: (error?: unknown) => void,
) {
  if (!env.COMPLETION_REVIEW_ENABLED) {
    response
      .status(404)
      .json({ error: { code: "NOT_FOUND", message: "Route not found" } });
    return;
  }
  next();
}

function sendValidationError(response: Response, error: z.ZodError) {
  response.status(422).json({
    error: {
      code: "VALIDATION_FAILED",
      message: error.issues.map((issue) => issue.message).join(", "),
    },
  });
}

function routeId(value: string | string[]): string {
  return Array.isArray(value) ? value[0] : value;
}

router.get("/", requireAuth, async (request, response) => {
  const parsed = listSchema.safeParse(request.query);
  if (!parsed.success) {
    sendValidationError(response, parsed.error);
    return;
  }
  response
    .status(200)
    .json({ data: await listJobs(request.auth!, parsed.data) });
});

router.get("/today", requireAuth, async (request, response) => {
  const parsed = todaySchema.safeParse(request.query);
  if (!parsed.success) {
    sendValidationError(response, parsed.error);
    return;
  }
  response.status(200).json({
    data: await listTechnicianToday(request.auth!, parsed.data.date),
  });
});

router.post(
  "/",
  requireAuth,
  requireRole(...managerRoles),
  async (request, response) => {
    const parsed = jobSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(201).json({
      data: await createJob(request.auth!, parsed.data),
    });
  },
);

router.get("/:jobId", requireAuth, async (request, response) => {
  response.status(200).json({
    data: await getJob(request.auth!, routeId(request.params.jobId)),
  });
});

router.patch(
  "/:jobId",
  requireAuth,
  requireRole(...managerRoles),
  async (request, response) => {
    const parsed = updateJobSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(200).json({
      data: await updateJob(
        request.auth!,
        routeId(request.params.jobId),
        parsed.data,
      ),
    });
  },
);

router.post(
  "/:jobId/assign",
  requireAuth,
  requireRole(...managerRoles),
  async (request, response) => {
    const parsed = assignSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(200).json({
      data: await assignJob(
        request.auth!,
        routeId(request.params.jobId),
        parsed.data.technicianId,
      ),
    });
  },
);

router.post(
  "/:jobId/status",
  requireAuth,
  idempotent,
  async (request, response) => {
    const parsed = statusSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(200).json({
      data: await transitionJob(
        request.auth!,
        routeId(request.params.jobId),
        parsed.data.status as JobStatusValue,
        parsed.data.reason,
      ),
    });
  },
);

// Start an EN_ROUTE job with the customer handshake code (assigned
// technician only). The role/assignment/state checks live in the service.
router.post(
  "/:jobId/start",
  requireAuth,
  handshakeRateLimiter,
  idempotent,
  async (request, response) => {
    const parsed = startJobSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(200).json({
      data: await startJobWithCode(
        request.auth!,
        routeId(request.params.jobId),
        parsed.data.code,
      ),
    });
  },
);

// Staff override for the handshake start (OWNER/DISPATCHER, reason
// required and audited). Role enforcement lives in the service.
router.post(
  "/:jobId/start/override",
  requireAuth,
  idempotent,
  async (request, response) => {
    const parsed = overrideStartSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(200).json({
      data: await overrideStartJob(
        request.auth!,
        routeId(request.params.jobId),
        parsed.data.reason,
      ),
    });
  },
);

router.get("/:jobId/findings", requireAuth, async (request, response) => {
  response.status(200).json({
    data: await listJobFindings(
      request.auth!,
      routeId(request.params.jobId),
      request.auth!.role !== "OWNER" && request.auth!.role !== "DISPATCHER",
    ),
  });
});

router.post(
  "/:jobId/findings",
  requireAuth,
  idempotent,
  async (request, response) => {
    const parsed = findingSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(201).json({
      data: await addJobFinding(
        request.auth!,
        routeId(request.params.jobId),
        parsed.data,
      ),
    });
  },
);

router.post(
  "/:jobId/review",
  requireAuth,
  completionReviewEnabled,
  requireRole(...managerRoles),
  async (request, response) => {
    const parsed = reviewSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(200).json({
      data: await reviewCompletedJob(
        request.auth!,
        routeId(request.params.jobId),
        parsed.data.decision,
        parsed.data.note,
      ),
    });
  },
);

router.post(
  "/:jobId/change-requests",
  requireAuth,
  completionReviewEnabled,
  async (request, response) => {
    const parsed = changeRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(201).json({
      data: await createJobChangeRequest(
        request.auth!,
        routeId(request.params.jobId),
        parsed.data,
      ),
    });
  },
);

router.get(
  "/:jobId/change-requests",
  requireAuth,
  completionReviewEnabled,
  async (request, response) => {
    response.status(200).json({
      data: await listJobChangeRequests(
        request.auth!,
        routeId(request.params.jobId),
      ),
    });
  },
);

router.post(
  "/:jobId/repair-quote",
  requireAuth,
  completionReviewEnabled,
  async (request, response) => {
    response.status(201).json({
      data: await createRepairQuoteFromFindings(
        request.auth!,
        routeId(request.params.jobId),
      ),
    });
  },
);

router.post(
  "/:jobId/change-requests/:changeRequestId/quote",
  requireAuth,
  completionReviewEnabled,
  async (request, response) => {
    response.status(201).json({
      data: await quoteJobChangeRequest(
        request.auth!,
        routeId(request.params.jobId),
        routeId(request.params.changeRequestId),
      ),
    });
  },
);

router.post(
  "/:jobId/change-requests/:changeRequestId/authorize",
  requireAuth,
  completionReviewEnabled,
  async (request, response) => {
    const parsed = authorizeSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(200).json({
      data: await authorizeJobChangeRequest(
        request.auth!,
        routeId(request.params.jobId),
        routeId(request.params.changeRequestId),
        parsed.data.reason,
      ),
    });
  },
);

router.post(
  "/:jobId/change-requests/:changeRequestId/decline",
  requireAuth,
  completionReviewEnabled,
  async (request, response) => {
    response.status(200).json({
      data: await declineJobChangeRequest(
        request.auth!,
        routeId(request.params.jobId),
        routeId(request.params.changeRequestId),
      ),
    });
  },
);

router.post(
  "/:jobId/change-requests/:changeRequestId/withdraw",
  requireAuth,
  completionReviewEnabled,
  async (request, response) => {
    response.status(200).json({
      data: await withdrawJobChangeRequest(
        request.auth!,
        routeId(request.params.jobId),
        routeId(request.params.changeRequestId),
      ),
    });
  },
);

router.post(
  "/:jobId/photos/presign",
  requireAuth,
  async (request, response) => {
    const parsed = presignPhotoSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(201).json({
      data: await presignJobPhoto(
        request.auth!,
        routeId(request.params.jobId),
        parsed.data.mimeType,
      ),
    });
  },
);

router.post(
  "/:jobId/photos",
  requireAuth,
  idempotent,
  async (request, response) => {
    const parsed = photoSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(201).json({
      data: await addJobPhoto(
        request.auth!,
        routeId(request.params.jobId),
        parsed.data,
      ),
    });
  },
);

router.post(
  "/:jobId/parts",
  requireAuth,
  idempotent,
  async (request, response) => {
    const parsed = partSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(201).json({
      data: await addJobPart(
        request.auth!,
        routeId(request.params.jobId),
        parsed.data,
      ),
    });
  },
);

router.patch(
  "/:jobId/parts/:partId",
  requireAuth,
  requireRole(...managerRoles),
  async (request, response) => {
    const parsed = partPriceSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(200).json({
      data: await priceJobPart(
        request.auth!,
        routeId(request.params.jobId),
        routeId(request.params.partId),
        parsed.data.unitPriceMinor,
      ),
    });
  },
);

router.patch(
  "/:jobId/change-requests/:changeRequestId",
  requireAuth,
  completionReviewEnabled,
  requireRole(...managerRoles),
  async (request, response) => {
    const parsed = changeRequestPriceSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(200).json({
      data: await priceJobChangeRequest(
        request.auth!,
        routeId(request.params.jobId),
        routeId(request.params.changeRequestId),
        parsed.data.estimatedPriceMinor,
      ),
    });
  },
);

router.post(
  "/:jobId/complete",
  requireAuth,
  idempotent,
  async (request, response) => {
    const parsed = completionSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(200).json({
      data: await completeJob(
        request.auth!,
        routeId(request.params.jobId),
        parsed.data.summary,
        {
          autoInvoice: parsed.data.autoInvoice,
          allowZeroAmountInvoice: parsed.data.allowZeroAmountInvoice,
        },
      ),
    });
  },
);

router.post(
  "/:jobId/notes",
  requireAuth,
  idempotent,
  async (request, response) => {
    const parsed = noteSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(201).json({
      data: await addJobNote(
        request.auth!,
        routeId(request.params.jobId),
        parsed.data.body,
        parsed.data.visibility as NoteVisibilityValue,
      ),
    });
  },
);

router.get("/:jobId/history", requireAuth, async (request, response) => {
  response.status(200).json({
    data: await getJobHistory(request.auth!, routeId(request.params.jobId)),
  });
});

// Mount portal staff routes under /jobs/:jobId — the staff router itself
// defines /portal-access, /portal-access/reissue and /portal-access/deactivate,
// so the composed paths match the API contract.
router.use("/:jobId", portalStaffRouter);

export { router as jobRouter };
