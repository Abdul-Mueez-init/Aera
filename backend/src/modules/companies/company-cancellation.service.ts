import { AppError } from "../../common/errors.js";
import { verifyPassword } from "../../common/auth/password.js";
import type { AuthContext } from "../../common/auth/auth.types.js";
import { prisma } from "../../db/prisma.js";

/**
 * How long the owner can reopen a cancelled company on their own. After
 * this it is support-only. Data is never deleted either way, and no
 * deletion date is promised anywhere.
 */
export const COMPANY_REACTIVATION_WINDOW_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

export function reactivateUntil(cancelledAt: Date): Date {
  return new Date(
    cancelledAt.getTime() + COMPANY_REACTIVATION_WINDOW_DAYS * DAY_MS,
  );
}

/**
 * What a client needs to show the read-only banner: when the company was
 * cancelled and until when the owner can reopen it themselves. Both are
 * null for an active company. Derived from the stored date only, so it
 * carries nothing secret.
 */
export interface CompanyLifecycleView {
  cancelledAt: Date | null;
  reactivateUntil: Date | null;
}

export function companyLifecycleView(
  cancelledAt: Date | null,
): CompanyLifecycleView {
  return {
    cancelledAt,
    reactivateUntil: cancelledAt === null ? null : reactivateUntil(cancelledAt),
  };
}

export interface CancelResult {
  cancelledAt: Date;
  reactivateUntil: Date;
  /** True when the company was already cancelled: nothing was changed. */
  alreadyCancelled: boolean;
}

export interface ReactivateResult {
  /** True only when this call reopened the company. */
  reactivated: boolean;
}

/**
 * Cancels the caller's own company: it becomes read-only. Nothing is
 * deleted and no session is revoked - the team can still sign in, look
 * and export. Callers must be the OWNER (enforced by the route).
 *
 * The password is checked first, on the server, so a stolen session alone
 * cannot cancel. Calling it again is safe: the guarded update changes the
 * row at most once, so the first who/when is never overwritten and only one
 * audit event exists, even under concurrent calls.
 */
export async function cancelCompany(
  context: AuthContext,
  password: string,
): Promise<CancelResult> {
  const user = await prisma.user.findUnique({
    where: { id: context.userId },
    select: { passwordHash: true },
  });
  const passwordMatches = user?.passwordHash
    ? await verifyPassword(password, user.passwordHash)
    : false;
  if (!passwordMatches) {
    // 403, not 401: the client treats every 401 as "session expired".
    throw new AppError(
      "PASSWORD_INCORRECT",
      "That password isn't right. Check it and try again.",
      403,
    );
  }

  return prisma.$transaction(async (tx) => {
    const now = new Date();
    const claimed = await tx.company.updateMany({
      where: { id: context.companyId, cancelledAt: null },
      data: { cancelledAt: now },
    });

    if (claimed.count === 1) {
      await tx.companyLifecycleEvent.create({
        data: {
          companyId: context.companyId,
          actorUserId: context.userId,
          type: "CANCELLED",
          createdAt: now,
        },
      });
      return {
        cancelledAt: now,
        reactivateUntil: reactivateUntil(now),
        alreadyCancelled: false,
      };
    }

    const company = await tx.company.findUniqueOrThrow({
      where: { id: context.companyId },
      select: { cancelledAt: true },
    });
    if (company.cancelledAt === null) {
      // Reopened between our two statements. Do not guess: let the caller retry.
      throw new AppError(
        "COMPANY_STATE_CHANGED",
        "The account was just changed. Please try again.",
        409,
      );
    }
    return {
      cancelledAt: company.cancelledAt,
      reactivateUntil: reactivateUntil(company.cancelledAt),
      alreadyCancelled: true,
    };
  });
}

/**
 * Reopens the caller's company if it was cancelled less than
 * COMPANY_REACTIVATION_WINDOW_DAYS ago. Reopening a company that is not
 * cancelled changes nothing. After the window it is support-only.
 */
export async function reactivateCompany(
  context: AuthContext,
): Promise<ReactivateResult> {
  return prisma.$transaction(async (tx) => {
    const now = new Date();
    const windowStart = new Date(
      now.getTime() - COMPANY_REACTIVATION_WINDOW_DAYS * DAY_MS,
    );
    const claimed = await tx.company.updateMany({
      where: {
        id: context.companyId,
        cancelledAt: { not: null, gt: windowStart },
      },
      data: { cancelledAt: null },
    });

    if (claimed.count === 1) {
      await tx.companyLifecycleEvent.create({
        data: {
          companyId: context.companyId,
          actorUserId: context.userId,
          type: "REACTIVATED",
          createdAt: now,
        },
      });
      return { reactivated: true };
    }

    const company = await tx.company.findUniqueOrThrow({
      where: { id: context.companyId },
      select: { cancelledAt: true },
    });
    if (company.cancelledAt === null) {
      return { reactivated: false };
    }
    throw new AppError(
      "REACTIVATION_WINDOW_ENDED",
      `The ${COMPANY_REACTIVATION_WINDOW_DAYS} days to reopen this account on your own have passed. Contact Aera support and we will reopen it. Your data is kept.`,
      403,
    );
  });
}
