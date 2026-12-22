/**
 * The outbox dedupe key must tell occurrences of an event apart: a second
 * reschedule or the next reminder is a new message, the same occurrence
 * published twice is not.
 */
import request from "supertest";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.NOTIFICATION_OUTBOX_ENABLED = "true";
  process.env.COMPLETION_REVIEW_ENABLED = "true";
});

type App = ReturnType<(typeof import("../src/app.js"))["buildApp"]>;
let app: App;
let prisma: (typeof import("../src/db/prisma.js"))["prisma"];
let publisher: (typeof import("../src/modules/notifications/notification.port.js"))["notificationPublisher"];
let sweepReminders: (typeof import("../src/modules/invoices/invoice-reminder.service.js"))["runInvoiceReminderSweep"];

beforeAll(async () => {
  app = (await import("../src/app.js")).buildApp();
  prisma = (await import("../src/db/prisma.js")).prisma;
  publisher = (
    await import("../src/modules/notifications/notification.port.js")
  ).notificationPublisher;
  sweepReminders = (
    await import("../src/modules/invoices/invoice-reminder.service.js")
  ).runInvoiceReminderSweep;
}, 60000);

const DAY_MS = 86_400_000;
const unique = () => `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;

async function seed() {
  const res = await request(app)
    .post("/api/v1/auth/register")
    .send({
      email: `nd-${unique()}@example.com`,
      password: "correct-horse-battery-staple",
      firstName: "Owner",
      lastName: "Nd",
      companyName: `Nd ${unique()}`,
    });
  expect(res.status).toBe(201);
  const companyId = res.body.data.company.id as string;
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
  const technician = await prisma.user.create({
    data: {
      email: `nd-tech-${unique()}@example.com`,
      firstName: "Tess",
      lastName: "Tech",
      memberships: {
        create: { companyId, role: "TECHNICIAN", status: "ACTIVE" },
      },
    },
  });
  return {
    companyId,
    ownerId: res.body.data.user.id as string,
    auth,
    customerId: customer.id,
    addressId: address.id,
    technicianId: technician.id,
  };
}

/** One in-app row per recipient per occurrence that was not deduped away. */
const queued = (companyId: string, template: string) => () =>
  prisma.notificationOutbox.count({
    where: { companyId, template, channel: "IN_APP" },
  });

/** Publishing is fire-and-forget, so give a (wrong) extra row time to land. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

async function expectQueued(count: () => Promise<number>, expected: number) {
  await settle();
  expect(await count()).toBe(expected);
}

async function createJob(fx: Awaited<ReturnType<typeof seed>>) {
  const res = await request(app).post("/api/v1/jobs").set(fx.auth).send({
    customerId: fx.customerId,
    serviceAddressId: fx.addressId,
    serviceType: "AC repair",
    problemDescription: "Warm air",
  });
  expect(res.status).toBe(201);
  return res.body.data.id as string;
}

describe("outbox dedupe per occurrence", () => {
  it("sends every reassignment and reschedule, but not an unchanged repeat", async () => {
    const fx = await seed();
    const jobId = await createJob(fx);
    const post = async (path: string, body: object) => {
      const res = await request(app).post(path).set(fx.auth).send(body);
      expect(res.status).toBe(200);
    };
    const assign = (technicianId: string | null) =>
      post(`/api/v1/jobs/${jobId}/assign`, { technicianId });
    const window = (day: number) => ({
      scheduledStart: new Date(Date.now() + day * DAY_MS).toISOString(),
      scheduledEnd: new Date(
        Date.now() + day * DAY_MS + 3_600_000,
      ).toISOString(),
    });
    const assigned = queued(fx.companyId, "JOB_ASSIGNED");
    const rescheduled = queued(fx.companyId, "JOB_RESCHEDULED");

    await assign(fx.technicianId);
    await expectQueued(assigned, 1);
    await assign(fx.technicianId);
    await expectQueued(assigned, 1);
    await assign(null);
    await settle();
    const afterUnassign = await assigned();
    await assign(fx.technicianId);
    await expectQueued(assigned, afterUnassign + 1);

    await post(`/api/v1/schedule/jobs/${jobId}/schedule`, window(1));
    const second = window(2);
    await post(`/api/v1/schedule/jobs/${jobId}/reschedule`, second);
    await expectQueued(rescheduled, 1);
    await post(`/api/v1/schedule/jobs/${jobId}/reschedule`, second);
    await expectQueued(rescheduled, 1);
    await post(`/api/v1/schedule/jobs/${jobId}/reschedule`, window(3));
    await expectQueued(rescheduled, 2);
  });

  it("sends the next window's invoice reminder, once", async () => {
    const fx = await seed();
    await prisma.invoice.create({
      data: {
        companyId: fx.companyId,
        customerId: fx.customerId,
        invoiceNumber: `INV-${unique()}`,
        status: "ISSUED",
        dueAt: new Date(Date.now() - 30 * DAY_MS),
        subtotalMinor: 100n,
        totalMinor: 100n,
        balanceDueMinor: 100n,
        currency: "USD",
      },
    });
    const reminders = queued(fx.companyId, "INVOICE_PAYMENT_REMINDER");
    const now = new Date();

    await sweepReminders(now, { intervalDays: 7 });
    await sweepReminders(now, { intervalDays: 7 });
    await expectQueued(reminders, 1);
    await sweepReminders(new Date(now.getTime() + 7 * DAY_MS), {
      intervalDays: 7,
    });
    await expectQueued(reminders, 2);
  });

  it("sends every change request and every request for review changes", async () => {
    const fx = await seed();
    const jobId = await createJob(fx);
    await prisma.job.update({
      where: { id: jobId },
      data: { status: "IN_PROGRESS" },
    });
    const submitted = queued(fx.companyId, "JOB_CHANGE_REQUEST_SUBMITTED");
    for (const reason of ["Leaking coil", "Bad capacitor"]) {
      const res = await request(app)
        .post(`/api/v1/jobs/${jobId}/change-requests`)
        .set(fx.auth)
        .send({ reason, description: reason });
      expect(res.status).toBe(201);
    }
    await expectQueued(submitted, 2);

    await prisma.job.update({
      where: { id: jobId },
      data: { status: "COMPLETED", assignedTechnicianId: fx.technicianId },
    });
    const reviews = queued(fx.companyId, "JOB_REVIEW_CHANGES_REQUESTED");
    for (const note of ["Add an after photo", "Still missing"]) {
      // The technician resubmits, which puts the review back to pending.
      await prisma.job.update({
        where: { id: jobId },
        data: { reviewState: "PENDING" },
      });
      const res = await request(app)
        .post(`/api/v1/jobs/${jobId}/review`)
        .set(fx.auth)
        .send({ decision: "CHANGES_REQUESTED", note });
      expect(res.status).toBe(200);
    }
    await expectQueued(reviews, 2);
  });

  it("tells two disputes on one invoice apart and still drops a true duplicate", async () => {
    const fx = await seed();
    const opened = queued(fx.companyId, "INVOICE_DISPUTE_OPENED");
    const event = {
      type: "INVOICE_DISPUTE_OPENED" as const,
      companyId: fx.companyId,
      invoiceId: "00000000-0000-0000-0000-000000000001",
    };

    await publisher.publish({ ...event, disputeId: "first" });
    await publisher.publish({ ...event, disputeId: "first" });
    await expectQueued(opened, 1);
    await publisher.publish({ ...event, disputeId: "second" });
    await expectQueued(opened, 2);
  });
});
