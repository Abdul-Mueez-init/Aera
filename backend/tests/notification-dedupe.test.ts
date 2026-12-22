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
  process.env.REQUESTS_ENABLED = "true";
});

type App = ReturnType<(typeof import("../src/app.js"))["buildApp"]>;
let app: App;
let prisma: (typeof import("../src/db/prisma.js"))["prisma"];
let publisher: (typeof import("../src/modules/notifications/notification.port.js"))["notificationPublisher"];
let conversation: typeof import("../src/modules/requests/request.conversation.js");
let quotes: typeof import("../src/modules/quotes/quote.service.js");
let sweepReminders: (typeof import("../src/modules/invoices/invoice-reminder.service.js"))["runInvoiceReminderSweep"];

beforeAll(async () => {
  app = (await import("../src/app.js")).buildApp();
  prisma = (await import("../src/db/prisma.js")).prisma;
  publisher = (
    await import("../src/modules/notifications/notification.port.js")
  ).notificationPublisher;
  conversation =
    await import("../src/modules/requests/request.conversation.js");
  quotes = await import("../src/modules/quotes/quote.service.js");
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

  async function createServiceRequest(fx: Awaited<ReturnType<typeof seed>>) {
    const res = await request(app)
      .post("/api/v1/service-requests")
      .set(fx.auth)
      .send({
        customerId: fx.customerId,
        serviceAddressId: fx.addressId,
        title: "No cooling",
        description: "Warm air",
        serviceCategory: "AC repair",
      });
    expect(res.status).toBe(201);
    return res.body.data.id as string;
  }

  it("sends every status change on one request", async () => {
    const fx = await seed();
    const requestId = await createServiceRequest(fx);
    const post = async (path: string, body: object, status = 200) => {
      const res = await request(app)
        .post(`/api/v1/service-requests/${requestId}/${path}`)
        .set(fx.auth)
        .send(body);
      expect(res.status).toBe(status);
    };
    const changed = queued(fx.companyId, "REQUEST_STATUS_CHANGED");

    await post("request-information", { body: "Which unit?" });
    await expectQueued(changed, 1);
    await post("messages", { body: "Never mind, found it" }, 201);
    await expectQueued(changed, 2);
    // No status change, so nothing new to say.
    await post("messages", { body: "See you soon" }, 201);
    await expectQueued(changed, 2);
    await post("request-information", { body: "Gate code?" });
    await expectQueued(changed, 3);
    // Waiting on the customer can't go straight to inspection: reply first.
    await post("messages", { body: "Got it" }, 201);
    await expectQueued(changed, 4);
    await post("mark-inspection", {});
    await expectQueued(changed, 5);
  });

  it("sends every customer reply and quote question", async () => {
    const fx = await seed();
    const requestId = await createServiceRequest(fx);
    const grant = await prisma.portalAccessGrant.create({
      data: {
        companyId: fx.companyId,
        customerId: fx.customerId,
        scope: "WORKSPACE",
        linkTokenHash: `nd-link-${unique()}`,
        linkExpiresAt: new Date(Date.now() + DAY_MS),
      },
    });
    const session = await prisma.portalSession.create({
      data: {
        grantId: grant.id,
        companyId: fx.companyId,
        customerId: fx.customerId,
        scope: "WORKSPACE",
        sessionTokenHash: `nd-session-${unique()}`,
        lastSeenAt: new Date(),
        expiresAt: new Date(Date.now() + DAY_MS),
      },
    });
    const portal = {
      portal: {
        scope: "WORKSPACE",
        companyId: fx.companyId,
        customerId: fx.customerId,
        sessionId: session.id,
      },
    } as unknown as Parameters<typeof conversation.postPortalMessage>[0];
    const provided = queued(fx.companyId, "REQUEST_INFO_PROVIDED");

    for (const expected of [1, 2]) {
      const res = await request(app)
        .post(`/api/v1/service-requests/${requestId}/request-information`)
        .set(fx.auth)
        .send({ body: "Which unit?" });
      expect(res.status).toBe(200);
      await conversation.postPortalMessage(portal, requestId, "Upstairs");
      await expectQueued(provided, expected);
    }

    const quote = await prisma.quote.create({
      data: {
        companyId: fx.companyId,
        customerId: fx.customerId,
        serviceRequestId: requestId,
        status: "SENT",
        subtotalMinor: 100n,
        totalMinor: 100n,
        currency: "USD",
      },
    });
    const customer = {
      companyId: fx.companyId,
      customerId: fx.customerId,
      sessionId: session.id,
    };
    await quotes.askQuoteQuestion(customer, quote.id, null, "Any warranty?");
    await expectQueued(provided, 3);
    await quotes.askQuoteQuestion(customer, quote.id, null, "And labour?");
    await expectQueued(provided, 4);
  });

  it("sends every resend and decision on a quote, but not a repeat", async () => {
    const fx = await seed();
    const jobId = await createJob(fx);
    const created = await request(app)
      .post("/api/v1/quotes")
      .set(fx.auth)
      .send({
        customerId: fx.customerId,
        jobId,
        currency: "USD",
        items: [
          { description: "Capacitor", quantity: "1", unitPriceMinor: 10000 },
        ],
      });
    expect(created.status).toBe(201);
    const quoteId = created.body.data.id as string;
    const post = async (path: string, body: object) => {
      const res = await request(app)
        .post(`/api/v1/quotes/${quoteId}/${path}`)
        .set(fx.auth)
        .send(body);
      expect(res.status).toBe(200);
    };
    const sent = queued(fx.companyId, "QUOTE_SENT");
    const declined = queued(fx.companyId, "QUOTE_DECLINED");
    const approved = queued(fx.companyId, "QUOTE_APPROVED");

    for (const round of [1, 2]) {
      await post("send", {});
      await expectQueued(sent, round);
      await post("respond", { action: "DECLINED" });
      await expectQueued(declined, round);
      await post("respond", { action: "DECLINED" });
      await expectQueued(declined, round);
    }
    await post("send", {});
    await expectQueued(sent, 3);
    await post("respond", { action: "APPROVED", reason: "Phoned in" });
    await expectQueued(approved, 1);
    // The portal path reaches the service even when already decided.
    await quotes.processQuoteResponse({
      quoteId,
      companyId: fx.companyId,
      jobId,
      action: "APPROVED",
      source: "STAFF",
      actorUserId: fx.ownerId,
    });
    await expectQueued(approved, 1);
  });
});
