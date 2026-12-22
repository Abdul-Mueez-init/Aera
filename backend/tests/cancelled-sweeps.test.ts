/**
 * B1 batch 2 - background sweeps and a cancelled (read-only) company.
 *
 * Upload cleanup deletes nothing while cancelled. The portal sweep still ends
 * what is finished (max age, never-opened link past expiry) and nothing that
 * reopening the company should bring back.
 */
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { deleteObjects } = vi.hoisted(() => ({ deleteObjects: vi.fn() }));

vi.mock(
  "../src/common/storage/supabase-storage.adapter.js",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    deleteRequestMediaObjects: deleteObjects,
  }),
);

type App = ReturnType<(typeof import("../src/app.js"))["buildApp"]>;
let app: App;
let prisma: (typeof import("../src/db/prisma.js"))["prisma"];
let sweepUploads: (typeof import("../src/modules/requests/request.media.js"))["sweepExpiredRequestUploads"];
let sweepPortal: (typeof import("../src/modules/portal/portal-sweep.service.js"))["runPortalSweep"];
let sweepBooking: (typeof import("../src/modules/scheduling/booking.service.js"))["expireBookingRecords"];

beforeAll(async () => {
  app = (await import("../src/app.js")).buildApp();
  prisma = (await import("../src/db/prisma.js")).prisma;
  sweepUploads = (await import("../src/modules/requests/request.media.js"))
    .sweepExpiredRequestUploads;
  sweepPortal = (await import("../src/modules/portal/portal-sweep.service.js"))
    .runPortalSweep;
  sweepBooking = (await import("../src/modules/scheduling/booking.service.js"))
    .expireBookingRecords;
}, 60000);

beforeEach(async () => {
  deleteObjects.mockReset().mockResolvedValue(undefined);
  // The upload sweep is capped and cross-company.
  await prisma.serviceRequestUpload.deleteMany({});
});

const PASSWORD = "correct-horse-battery-staple";
const DAY_MS = 86_400_000;
const daysFromNow = (days: number) => new Date(Date.now() + days * DAY_MS);

let seq = 0;
function unique() {
  seq += 1;
  return `${Date.now()}-${seq}-${Math.floor(Math.random() * 1_000_000)}`;
}

async function seed() {
  const res = await request(app)
    .post("/api/v1/auth/register")
    .send({
      email: `cs-${unique()}@example.com`,
      password: PASSWORD,
      firstName: "Owner",
      lastName: "Cs",
      companyName: `Cs ${unique()}`,
    });
  expect(res.status).toBe(201);
  const companyId = res.body.data.company.id as string;
  const userId = res.body.data.user.id as string;
  const auth = { Authorization: `Bearer ${res.body.data.accessToken}` };
  const customer = await prisma.customer.create({
    data: { companyId, firstName: "Casey", lastName: "Customer" },
  });
  const address = await prisma.serviceAddress.create({
    data: {
      companyId,
      customerId: customer.id,
      label: "Home",
      line1: "1 Main St",
      city: "Austin",
      countryCode: "US",
    },
  });
  const serviceRequest = await prisma.serviceRequest.create({
    data: {
      companyId,
      customerId: customer.id,
      serviceAddressId: address.id,
      requestNumber: 1,
      title: "No cooling",
      description: "AC is warm",
      serviceCategory: "HVAC",
      source: "PHONE",
    },
  });
  return {
    companyId,
    userId,
    auth,
    customerId: customer.id,
    addressId: address.id,
    requestId: serviceRequest.id,
  };
}
type Fixture = Awaited<ReturnType<typeof seed>>;

async function cancel(fx: Fixture) {
  const res = await request(app)
    .post("/api/v1/companies/current/cancel")
    .set(fx.auth)
    .send({ password: PASSWORD });
  expect(res.status).toBe(200);
}

async function reopen(fx: Fixture) {
  const res = await request(app)
    .post("/api/v1/companies/current/reactivate")
    .set(fx.auth)
    .send({});
  expect(res.status).toBe(200);
}

function expiredUpload(fx: Fixture) {
  return prisma.serviceRequestUpload.create({
    data: {
      companyId: fx.companyId,
      requestId: fx.requestId,
      uploaderType: "STAFF",
      uploaderUserId: fx.userId,
      objectKey: `test/${unique()}.jpg`,
      mimeType: "image/jpeg",
      expiresAt: daysFromNow(-3),
    },
  });
}

let jobNumber = 0;
function job(fx: Fixture, data: Record<string, unknown> = {}) {
  jobNumber += 1;
  return prisma.job.create({
    data: {
      companyId: fx.companyId,
      customerId: fx.customerId,
      serviceAddressId: fx.addressId,
      jobNumber,
      serviceType: "AC repair",
      problemDescription: "Warm air",
      ...data,
    },
  });
}

function grant(fx: Fixture, data: Record<string, unknown>) {
  return prisma.portalAccessGrant.create({
    data: {
      companyId: fx.companyId,
      customerId: fx.customerId,
      linkTokenHash: unique(),
      linkExpiresAt: daysFromNow(2),
      ...data,
    },
  });
}

const reasonOf = async (id: string) => {
  const row = await prisma.portalAccessGrant.findUniqueOrThrow({
    where: { id },
  });
  return row.status === "ACTIVE" ? "ACTIVE" : row.deactivatedReason;
};

describe("cancelled company: request upload cleanup", () => {
  it("skips the cancelled company, cleans the active one, and resumes", async () => {
    const cancelled = await seed();
    const active = await seed();
    const held = await expiredUpload(cancelled);
    const swept = await expiredUpload(active);
    await cancel(cancelled);

    expect(await sweepUploads()).toBe(1);
    expect(deleteObjects).toHaveBeenCalledWith([swept.objectKey]);
    expect(
      await prisma.serviceRequestUpload.count({ where: { id: held.id } }),
    ).toBe(1);

    await reopen(cancelled);
    expect(await sweepUploads()).toBe(1);
    expect(deleteObjects).toHaveBeenLastCalledWith([held.objectKey]);
  });
});

describe("cancelled company: portal sweep", () => {
  it("ends only finished access and leaves what reopening brings back", async () => {
    const fx = await seed();
    const done = { status: "COMPLETED", completedAt: daysFromNow(-1) };
    const unopened = await grant(fx, { jobId: (await job(fx)).id });
    const opened = await grant(fx, {
      scope: "WORKSPACE",
      linkConsumedAt: new Date(),
      linkExpiresAt: daysFromNow(-1),
    });
    const recent = await job(fx, done);
    const recentGrant = await grant(fx, {
      jobId: recent.id,
      linkConsumedAt: new Date(),
    });
    // Unpaid (as a held payment leaves it) even though the review is in.
    await prisma.invoice.create({
      data: {
        companyId: fx.companyId,
        customerId: fx.customerId,
        jobId: recent.id,
        invoiceNumber: `INV-${unique()}`,
        status: "ISSUED",
        subtotalMinor: 100n,
        totalMinor: 100n,
        balanceDueMinor: 100n,
        currency: "USD",
      },
    });
    await prisma.customerReview.create({
      data: {
        companyId: fx.companyId,
        customerId: fx.customerId,
        jobId: recent.id,
        rating: 5,
      },
    });
    const unused = await grant(fx, {
      jobId: (await job(fx)).id,
      linkExpiresAt: daysFromNow(-1),
    });
    const old = await grant(fx, {
      jobId: (await job(fx, { ...done, completedAt: daysFromNow(-90) })).id,
      linkConsumedAt: new Date(),
    });
    await cancel(fx);

    await sweepPortal(new Date(), { postCompletionMaxDays: 30 });

    expect(await reasonOf(unopened.id)).toBe("ACTIVE");
    expect(await reasonOf(opened.id)).toBe("ACTIVE");
    expect(await reasonOf(recentGrant.id)).toBe("ACTIVE");
    expect(await reasonOf(unused.id)).toBe("AUTO_LINK_UNUSED");
    expect(await reasonOf(old.id)).toBe("AUTO_MAX_AGE");
  });
});

describe("cancelled company: booking expiry sweep", () => {
  it("leaves its holds and proposals alone, expires the active one's, and resumes", async () => {
    const cancelled = await seed();
    const active = await seed();
    const overdue = async (fx: Fixture) => {
      const window = {
        windowStart: daysFromNow(1),
        windowEnd: daysFromNow(2),
      };
      const hold = await prisma.appointmentHold.create({
        data: {
          companyId: fx.companyId,
          requestId: fx.requestId,
          expiresAt: daysFromNow(-1),
          ...window,
        },
      });
      const proposal = await prisma.appointmentProposal.create({
        data: {
          companyId: fx.companyId,
          requestId: fx.requestId,
          windows: [],
          expiresAt: daysFromNow(-1),
        },
      });
      return { holdId: hold.id, proposalId: proposal.id };
    };
    const statuses = async (ids: { holdId: string; proposalId: string }) => [
      (
        await prisma.appointmentHold.findUniqueOrThrow({
          where: { id: ids.holdId },
        })
      ).status,
      (
        await prisma.appointmentProposal.findUniqueOrThrow({
          where: { id: ids.proposalId },
        })
      ).status,
    ];
    const held = await overdue(cancelled);
    const swept = await overdue(active);
    await cancel(cancelled);

    await sweepBooking();
    expect(await statuses(held)).toEqual(["HELD", "OPEN"]);
    expect(await statuses(swept)).toEqual(["EXPIRED", "EXPIRED"]);

    await reopen(cancelled);
    await sweepBooking();
    expect(await statuses(held)).toEqual(["EXPIRED", "EXPIRED"]);
  });
});
