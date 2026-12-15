import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../../common/auth/auth.middleware.js";
import { getOwnerSummary } from "./owner-summary.service.js";

const router = Router();

const ALLOWED_DAYS = ["1", "3", "7", "30", "60", "90", "180", "365"] as const;
const DEFAULT_DAYS = 30;

// An exact string allowlist: z.coerce would also accept "", "07" or "3e1".
const ownerSummarySchema = z.object({
  days: z
    .enum(ALLOWED_DAYS, {
      message: `days must be one of ${ALLOWED_DAYS.join(", ")}`,
    })
    .transform(Number)
    .optional(),
});

// OWNER only: revenue is owner data.
router.get(
  "/owner-summary",
  requireAuth,
  requireRole("OWNER"),
  async (request, response) => {
    const parsed = ownerSummarySchema.safeParse(request.query);
    if (!parsed.success) {
      response.status(422).json({
        error: {
          code: "VALIDATION_FAILED",
          message: parsed.error.issues.map((issue) => issue.message).join(", "),
        },
      });
      return;
    }

    response.status(200).json({
      data: await getOwnerSummary(
        request.auth!.companyId,
        parsed.data.days ?? DEFAULT_DAYS,
      ),
    });
  },
);

export const reportRouter = router;
