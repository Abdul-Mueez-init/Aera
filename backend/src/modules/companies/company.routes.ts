import { Router } from "express";
import { z } from "zod";
import {
  allowWhenCompanyCancelled,
  requireAuth,
  requireRole,
} from "../../common/auth/auth.middleware.js";
import { companyCancelRateLimiter } from "../../common/rateLimit.js";
import {
  cancelCompany,
  reactivateCompany,
} from "./company-cancellation.service.js";
import { AppError } from "../../common/errors.js";
import { prisma } from "../../db/prisma.js";
import { createCompanyLogoReadUrl } from "../../common/storage/supabase-storage.adapter.js";
import { onboardingRouter } from "./onboarding.routes.js";

const router = Router();
router.use("/current/onboarding", onboardingRouter);

const cancelCompanySchema = z.object({
  password: z.string().min(1).max(200),
});

const createCompanySchema = z.object({
  name: z.string().trim().min(1).max(120),
  slug: z.string().trim().min(1).max(60).optional(),
  timezone: z.string().trim().min(1).max(80).default("UTC"),
  defaultCurrency: z.string().trim().length(3).toUpperCase().default("USD"),
});

const updateCompanySchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    timezone: z.string().trim().min(1).max(80).optional(),
    defaultCurrency: z.string().trim().length(3).toUpperCase().optional(),
    // Phase 7.4/7.7 — company-wide deposit defaults prefilled on quotes.
    defaultDepositType: z.enum(["NONE", "FIXED", "PERCENT"]).optional(),
    defaultDepositValue: z
      .number()
      .int()
      .nonnegative()
      .max(100_000_000)
      .optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one field must be provided",
  });

function createSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
}

router.post(
  "/",
  requireAuth,
  requireRole("OWNER"),
  async (request, response) => {
    const parsed = createCompanySchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(422).json({
        error: {
          code: "VALIDATION_FAILED",
          message: parsed.error.issues.map((issue) => issue.message).join(", "),
        },
      });
      return;
    }

    try {
      const result = await prisma.$transaction(async (transaction) => {
        const company = await transaction.company.create({
          data: {
            name: parsed.data.name,
            slug: createSlug(parsed.data.slug ?? parsed.data.name),
            timezone: parsed.data.timezone,
            defaultCurrency: parsed.data.defaultCurrency,
          },
        });
        await transaction.companyMember.create({
          data: {
            companyId: company.id,
            userId: request.auth!.userId,
            role: "OWNER",
            status: "ACTIVE",
          },
        });
        return company;
      });

      response.status(201).json({
        data: {
          id: result.id,
          name: result.name,
          slug: result.slug,
          timezone: result.timezone,
          defaultCurrency: result.defaultCurrency,
        },
      });
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "P2002"
      ) {
        throw new AppError(
          "COMPANY_ALREADY_EXISTS",
          "Company slug already exists",
          409,
        );
      }
      throw error;
    }
  },
);

import {
  listMembers,
  inviteMember,
  resendInvitation,
  updateMember,
  removeMember,
} from "./member.service.js";

const inviteSchema = z.object({
  email: z.string().trim().email(),
  firstName: z.string().trim().min(1).max(60),
  lastName: z.string().trim().min(1).max(60),
  role: z.enum(["OWNER", "DISPATCHER", "TECHNICIAN"]),
});

const updateMemberSchema = z
  .object({
    role: z.enum(["OWNER", "DISPATCHER", "TECHNICIAN"]).optional(),
    status: z.enum(["ACTIVE", "SUSPENDED"]).optional(),
  })
  .refine((data) => data.role !== undefined || data.status !== undefined, {
    message: "Either role or status must be provided",
  });

router.get(
  "/current/members",
  requireAuth,
  requireRole("OWNER", "DISPATCHER"),
  async (request, response) => {
    const members = await listMembers(request.auth!);
    response.status(200).json({ data: members });
  },
);

router.get("/current/logo", requireAuth, async (request, response) => {
  const companyId = request.auth!.companyId;
  const company = await prisma.company.findFirst({
    where: {
      id: companyId,
      memberships: {
        some: { userId: request.auth!.userId, status: "ACTIVE" },
      },
    },
    select: { logoObjectKey: true },
  });
  if (!company) {
    throw new AppError("TENANT_ACCESS_DENIED", "Company access denied", 403);
  }
  const logoUrl = company.logoObjectKey
    ? await createCompanyLogoReadUrl(companyId, company.logoObjectKey)
    : null;
  response.status(200).json({ data: { logoUrl } });
});

router.post(
  "/current/invitations",
  requireAuth,
  requireRole("OWNER"),
  async (request, response) => {
    const parsed = inviteSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(422).json({
        error: {
          code: "VALIDATION_FAILED",
          message: parsed.error.issues.map((i) => i.message).join(", "),
        },
      });
      return;
    }
    const member = await inviteMember(request.auth!, parsed.data);
    response.status(201).json({ data: member });
  },
);

router.post(
  "/current/members/:memberId/resend-invitation",
  requireAuth,
  requireRole("OWNER"),
  async (request, response) => {
    const memberId = Array.isArray(request.params.memberId)
      ? request.params.memberId[0]
      : request.params.memberId;
    const member = await resendInvitation(request.auth!, memberId);
    response.status(200).json({ data: member });
  },
);

router.patch(
  "/current/members/:memberId",
  requireAuth,
  requireRole("OWNER"),
  async (request, response) => {
    const parsed = updateMemberSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(422).json({
        error: {
          code: "VALIDATION_FAILED",
          message: parsed.error.issues.map((i) => i.message).join(", "),
        },
      });
      return;
    }
    const memberId = Array.isArray(request.params.memberId)
      ? request.params.memberId[0]
      : request.params.memberId;
    const member = await updateMember(request.auth!, memberId, parsed.data);
    response.status(200).json({ data: member });
  },
);

router.delete(
  "/current/members/:memberId",
  requireAuth,
  requireRole("OWNER"),
  async (request, response) => {
    const memberId = Array.isArray(request.params.memberId)
      ? request.params.memberId[0]
      : request.params.memberId;
    const result = await removeMember(request.auth!, memberId);
    response.status(200).json({ data: result });
  },
);

const companySelect = {
  id: true,
  name: true,
  slug: true,
  timezone: true,
  defaultCurrency: true,
  defaultDepositType: true,
  defaultDepositValue: true,
} as const;

// defaultDepositValue is BigInt in Prisma; the public DTO carries it as a
// JSON-safe number (bounded to <= 100_000_000 by the update schema).
function serializeCompany<T extends { defaultDepositValue: bigint | null }>(
  company: T,
) {
  return {
    ...company,
    defaultDepositValue:
      company.defaultDepositValue === null
        ? null
        : Number(company.defaultDepositValue),
  };
}

// Only returns the company when the caller is still an ACTIVE member of it.
function findCompanyForMember(companyId: string, userId: string) {
  return prisma.company.findFirst({
    where: {
      id: companyId,
      memberships: { some: { userId, status: "ACTIVE" } },
    },
    select: companySelect,
  });
}

// "current" = the company in the caller's own access token. The client never
// chooses a company. This must be declared before "/:companyId" so that
// "current" is not read as a company ID.
router.get("/current", requireAuth, async (request, response) => {
  const { companyId, userId } = request.auth!;

  const company = await findCompanyForMember(companyId, userId);
  if (!company) {
    throw new AppError("TENANT_ACCESS_DENIED", "Company access denied", 403);
  }

  response.status(200).json({ data: serializeCompany(company) });
});

router.patch(
  "/current",
  requireAuth,
  requireRole("OWNER"),
  async (request, response) => {
    const parsed = updateCompanySchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(422).json({
        error: {
          code: "VALIDATION_FAILED",
          message: parsed.error.issues.map((issue) => issue.message).join(", "),
        },
      });
      return;
    }

    const { companyId, userId } = request.auth!;

    const company = await prisma.company.findFirst({
      where: {
        id: companyId,
        memberships: { some: { userId, status: "ACTIVE", role: "OWNER" } },
      },
      select: companySelect,
    });
    if (!company) {
      throw new AppError("TENANT_ACCESS_DENIED", "Company access denied", 403);
    }

    const updated = await prisma.company.update({
      where: { id: companyId },
      data: {
        ...parsed.data,
        ...(parsed.data.defaultDepositValue !== undefined
          ? { defaultDepositValue: BigInt(parsed.data.defaultDepositValue) }
          : {}),
      },
      select: companySelect,
    });

    response.status(200).json({ data: serializeCompany(updated) });
  },
);

// OWNER only. Cancelling makes the company read-only (nothing is deleted),
// so this route and the reopen route below are the only writes that still
// work once the company is cancelled (allowWhenCompanyCancelled).
router.post(
  "/current/cancel",
  allowWhenCompanyCancelled,
  requireAuth,
  requireRole("OWNER"),
  companyCancelRateLimiter,
  async (request, response) => {
    const parsed = cancelCompanySchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(422).json({
        error: {
          code: "VALIDATION_FAILED",
          message: "Enter your password to cancel.",
        },
      });
      return;
    }

    const result = await cancelCompany(request.auth!, parsed.data.password);
    response.status(200).json({ data: result });
  },
);

router.post(
  "/current/reactivate",
  allowWhenCompanyCancelled,
  requireAuth,
  requireRole("OWNER"),
  async (request, response) => {
    const result = await reactivateCompany(request.auth!);
    response.status(200).json({ data: result });
  },
);

router.get("/:companyId", requireAuth, async (request, response) => {
  const companyId = Array.isArray(request.params.companyId)
    ? request.params.companyId[0]
    : request.params.companyId;

  if (companyId !== request.auth!.companyId) {
    throw new AppError("TENANT_ACCESS_DENIED", "Company access denied", 403);
  }

  const company = await findCompanyForMember(companyId, request.auth!.userId);
  if (!company) {
    throw new AppError("TENANT_ACCESS_DENIED", "Company access denied", 403);
  }

  response.status(200).json({ data: serializeCompany(company) });
});

export { router as companyRouter };
