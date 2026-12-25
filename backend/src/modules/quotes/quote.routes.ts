import { Router, type Response } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../../common/auth/auth.middleware.js";
import { getFollowUpQueue } from "./quote-follow-up.service.js";
import {
  createJobForApprovedQuote,
  createQuote,
  getQuote,
  listQuotes,
  respondToQuote,
  reviseQuote,
  sendQuote,
  updateQuote,
  type QuoteStatusValue,
} from "./quote.service.js";

const router = Router();
const managerRoles = ["OWNER", "DISPATCHER"] as const;
const statuses = ["DRAFT", "SENT", "APPROVED", "DECLINED", "EXPIRED"] as const;

const itemSchema = z.object({
  description: z.string().trim().min(1).max(240),
  // QuoteItem.quantity is Decimal(10,2): at most 8 integer digits and
  // exactly the 2 decimal places the column can store. Anything finer
  // would be silently rounded by Postgres (corrupting the line total);
  // anything wider overflows the column and 500s. Zero is not a quantity.
  quantity: z
    .string()
    .regex(
      /^\d{1,8}(\.\d{1,2})?$/,
      "Quantity must be a decimal with up to 2 decimal places",
    )
    .refine((value) => Number(value) > 0, "Quantity must be greater than zero"),
  unitPriceMinor: z.number().int().nonnegative().max(100_000_000),
});
const createSchema = z.object({
  customerId: z.string().uuid(),
  jobId: z.string().uuid().optional(),
  serviceRequestId: z.string().uuid().optional(),
  basisJobId: z.string().uuid().optional(),
  kind: z
    .enum(["INSPECTION", "REPAIR", "INSTALLATION", "CHANGE_ORDER", "GENERAL"])
    .optional(),
  currency: z.string().regex(/^[A-Za-z]{3}$/),
  discountMinor: z.number().int().nonnegative().default(0),
  taxRateBps: z.number().int().min(0).max(10_000).default(0),
  // A past expiresAt is allowed at creation by design: drafts may carry
  // any date, and expiry is enforced at send/respond time (422
  // QUOTE_EXPIRED) and by the list/sweep — see quote-lifecycle tests.
  expiresAt: z.coerce.date().optional(),
  assumptions: z.string().trim().max(4000).optional(),
  exclusions: z.string().trim().max(4000).optional(),
  // Phase 7.4 — deposit terms. FIXED: minor units; PERCENT: basis points.
  depositType: z.enum(["NONE", "FIXED", "PERCENT"]).optional(),
  depositValue: z.number().int().nonnegative().max(100_000_000).optional(),
  items: z.array(itemSchema).min(1).max(100),
});
const listSchema = z.object({
  status: z.enum(statuses).optional(),
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().positive().max(100).default(20),
});
// B4b — `allowZeroAmount` confirms an all-$0 "courtesy quote". It never
// unlocks a quote that mixes priced and $0 lines (the service refuses it).
const sendSchema = z.object({
  allowZeroAmount: z.boolean().optional(),
});
const followUpSchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().positive().max(100).default(20),
});
const responseSchema = z.object({
  action: z.enum(["APPROVED", "DECLINED"]),
  // Phase 4.7: staff accept-on-behalf requires an audit reason.
  reason: z.string().trim().min(1).max(500).optional(),
});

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

router.get(
  "/",
  requireAuth,
  requireRole(...managerRoles),
  async (request, response) => {
    const parsed = listSchema.safeParse(request.query);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(200).json({
      data: await listQuotes(
        request.auth!,
        parsed.data.status as QuoteStatusValue | undefined,
        parsed.data.page,
        parsed.data.pageSize,
      ),
    });
  },
);

// Task 1.16a — registered before "/:quoteId" so "follow-up-queue" is never
// parsed as a quote id. Read-only; OWNER/DISPATCHER only (quotes carry pricing).
router.get(
  "/follow-up-queue",
  requireAuth,
  requireRole(...managerRoles),
  async (request, response) => {
    const parsed = followUpSchema.safeParse(request.query);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(200).json({
      data: await getFollowUpQueue(
        request.auth!,
        parsed.data.page,
        parsed.data.pageSize,
      ),
    });
  },
);

router.post(
  "/",
  requireAuth,
  requireRole(...managerRoles),
  async (request, response) => {
    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response
      .status(201)
      .json({ data: await createQuote(request.auth!, parsed.data) });
  },
);

router.patch(
  "/:quoteId",
  requireAuth,
  requireRole(...managerRoles),
  async (request, response) => {
    const parsed = createSchema
      .omit({ customerId: true, jobId: true, serviceRequestId: true })
      .safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(200).json({
      data: await updateQuote(
        request.auth!,
        routeId(request.params.quoteId),
        parsed.data,
      ),
    });
  },
);

router.post(
  "/:quoteId/revise",
  requireAuth,
  requireRole(...managerRoles),
  async (request, response) => {
    response.status(201).json({
      data: await reviseQuote(request.auth!, routeId(request.params.quoteId)),
    });
  },
);

router.get(
  "/:quoteId",
  requireAuth,
  requireRole(...managerRoles),
  async (request, response) => {
    response.status(200).json({
      data: await getQuote(request.auth!, routeId(request.params.quoteId)),
    });
  },
);

router.post(
  "/:quoteId/send",
  requireAuth,
  requireRole(...managerRoles),
  async (request, response) => {
    // Body is optional (existing clients send none). A malformed body is
    // rejected rather than silently ignored: a wrongly-typed allowZeroAmount
    // must never be read as "not confirmed" by accident.
    const parsed = sendSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(200).json({
      data: await sendQuote(
        request.auth!,
        routeId(request.params.quoteId),
        parsed.data,
      ),
    });
  },
);

// 201 when the job is made here, 200 when the quote already had one.
router.post(
  "/:quoteId/job",
  requireAuth,
  requireRole(...managerRoles),
  async (request, response) => {
    const result = await createJobForApprovedQuote(
      request.auth!,
      routeId(request.params.quoteId),
    );
    response.status(result.created ? 201 : 200).json({ data: result });
  },
);

router.post(
  "/:quoteId/respond",
  requireAuth,
  requireRole(...managerRoles),
  async (request, response) => {
    const parsed = responseSchema.safeParse(request.body);
    if (!parsed.success) {
      sendValidationError(response, parsed.error);
      return;
    }
    response.status(200).json({
      data: await respondToQuote(
        request.auth!,
        routeId(request.params.quoteId),
        parsed.data.action,
        parsed.data.reason,
      ),
    });
  },
);

export { router as quoteRouter };
