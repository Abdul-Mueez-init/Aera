/**
 * B1 batch 1 - a cancelled (read-only) company sends no messages.
 *
 * Durable outbox rows wait untouched and go out after reopen. In-memory jobs
 * are dropped (portal link and handshake drops are audited). Invoice reminders
 * pass over the company. Account-security email is never held back.
 *
 * Provider adapters are stubbed at the module boundary. Env flags are set
 * before src imports because env.ts parses once.
 */
import request from "supertest";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

process.env.NOTIFICATION_OUTBOX_ENABLED = "false";
// One attempt, so an undeliverable row reaches DEAD in a single pass.
process.env.NOTIFICATION_OUTBOX_MAX_ATTEMPTS = "1";

const { emailSend, smsSend, pushSend } = vi.hoisted(() => ({
  emailSend: vi.fn(),
  smsSend: vi.fn(),
  pushSend: vi.fn(),
}));

vi.mock("../src/modules/notifications/resend-email.adapter.js", () => ({
  resendEmailAdapter: { send: emailSend },
}));
vi.mock("../src/modules/notifications/textbee-sms.adapter.js", () => ({
  textbeeSmsAdapter: { send: smsSend },
}));
vi.mock(
  "../src/modules/notifications/fcm-push.adapter.js",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    fcmPushAdapter: { send: pushSend },
  }),
);

type App = ReturnType<(typeof import("../src/app.js"))["buildApp"]>;
let app: App;
let prisma: (typeof import("../src/db/prisma.js"))["prisma"];
let queue: (typeof import("../src/queue/in-process-queue.adapter.js"))["inProcessQueue"];
let publisher: (typeof import("../src/modules/notifications/notification.port.js"))["notificationPublisher"];
let enqueueOutbox: (typeof import("../src/modules/notifications/notification-outbox.service.js"))["enqueueNotificationOutbox"];
let sendPortalLink: (typeof import("../src/modules/portal/portal-delivery.service.js"))["sendPortalLink"];
let queueHandshake: (typeof import("../src/modules/jobs/handshake.service.js"))["queueHandshakeCodeDelivery"];
let sweepReminders: (typeof import("../src/modules/invoices/invoice-reminder.service.js"))["runInvoiceReminderSweep"];

beforeAll(async () => {
  app = (await import("../src/app.js")).buildApp();
  prisma = (await import("../src/db/prisma.js")).prisma;
  queue = (await import("../src/queue/in-process-queue.adapter.js"))
    .inProcessQueue;
  publisher = (
    await import("../src/modules/notifications/notification.port.js")
  ).notificationPublisher;
  enqueueOutbox = (
    await import("../src/modules/notifications/notification-outbox.service.js")
  ).enqueueNotificationOutbox;
  sendPortalLink = (
    await import("../src/modules/portal/portal-delivery.service.js")
  ).sendPortalLink;
  queueHandshake = (await import("../src/modules/jobs/handshake.service.js"))
    .queueHandshakeCodeDelivery;
  sweepReminders = (
    await import("../src/modules/invoices/invoice-reminder.service.js")
  ).runInvoiceReminderSweep;
}, 60000);

beforeEach(async () => {
  emailSend.mockReset().mockResolvedValue(undefined);
  smsSend.mockReset().mockResolvedValue(undefined);
  pushSend.mockReset().mockResolvedValue(undefined);
  // The outbox sweep takes the oldest rows across all companies, so rows left
  // behind by other suites would crowd out this file's own.
  await prisma.notificationOutbox.deleteMany({});
});

afterEach(async () => {
  await queue.onIdle();
});

const PASSWORD = "correct-horse-battery-staple";
const DAY_MS = 86_400_000;

let seq = 0;
function unique() {
  seq += 1;
  return `${Date.now()}-${seq}-${Math.floor(Math.random() * 1_000_000)}`;
}

function digits(length: number) {
  return String(Math.floor(Math.random() * 10 ** length)).padStart(length, "0");
}

async function seedCompany() {
  const ownerEmail = `cm-owner-${unique()}@example.com`;
  const res = await request(app)
    .post("/api/v1/auth/register")
    .send({
      email: ownerEmail,
      password: PASSWORD,
      firstName: "Owner",
      lastName: "Cm",
      companyName: `Cm ${unique()}`,
    });
  expect(res.status).toBe(201);
  const companyId = res.body.data.company.id as string;
  const userId = res.body.data.user.id as string;
  const auth = { Authorization: `Bearer ${res.body.data.accessToken}` };
  await prisma.user.update({
    where: { id: userId },
    data: { phone: `+1555${digits(7)}` },
  });
  await prisma.deviceToken.create({
    data: {
      companyId,
      userId,
      token: `device-${unique()}`,
      platform: "ANDROID",
    },
  });
  const customerEmail = `cm-customer-${unique()}@example.com`;
  const customer = await prisma.customer.create({
    data: {
      companyId,
      firstName: "Casey",
      lastName: "Customer",
      email: customerEmail,
      phone: `+1555${digits(7)}`,
    },
  });
  // Notification templates render nothing without a real record behind them.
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
    addressId: address.id,
    requestId: serviceRequest.id,
    companyId,
    userId,
    auth,
    ownerEmail,
    customerId: customer.id,
    customerEmail,
  };
}
type Fixture = Awaited<ReturnType<typeof seedCompany>>;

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

function emailedTo() {
  return emailSend.mock.calls.map((call) => (call[0] as { to: string }).to);
}

async function seedJob(fx: Fixture) {
  return prisma.job.create({
    data: {
      companyId: fx.companyId,
      customerId: fx.customerId,
      serviceAddressId: fx.addressId,
      jobNumber: 1,
      serviceType: "AC Repair",
      problemDescription: "Not cooling",
      status: "EN_ROUTE",
      assignedTechnicianId: fx.userId,
    },
  });
}

async function seedGrant(fx: Fixture, linkExpiresAt: Date) {
  return prisma.portalAccessGrant.create({
    data: {
      companyId: fx.companyId,
      customerId: fx.customerId,
      scope: "WORKSPACE",
      issuedBy: fx.userId,
      linkTokenHash: `hash-${unique()}`,
      linkExpiresAt,
      status: "ACTIVE",
    },
  });
}

async function seedPastDueInvoice(fx: Fixture) {
  return prisma.invoice.create({
    data: {
      companyId: fx.companyId,
      customerId: fx.customerId,
      invoiceNumber: `INV-CM-${unique()}`,
      status: "ISSUED",
      subtotalMinor: BigInt(50000),
      totalMinor: BigInt(50000),
      balanceDueMinor: BigInt(50000),
      currency: "USD",
      issuedAt: new Date(Date.now() - 10 * DAY_MS),
      dueAt: new Date(Date.now() - 2 * DAY_MS),
    },
  });
}

async function runOutbox() {
  await queue.enqueue("notification.outbox", {});
  await queue.onIdle();
}

async function queueStaffEmail(fx: Fixture) {
  await enqueueOutbox({
    companyId: fx.companyId,
    recipientUserId: fx.userId,
    channel: "EMAIL",
    template: "REQUEST_SUBMITTED",
    payload: { requestId: fx.requestId },
    dedupeKey: `cm-${unique()}`,
  });
}

function outboxRows(fx: Fixture) {
  return prisma.notificationOutbox.findMany({
    where: { companyId: fx.companyId },
  });
}

function audits(fx: Fixture, action: string) {
  return prisma.portalAuditEvent.findMany({
    where: { companyId: fx.companyId, action },
    select: { metadata: true },
  });
}

async function publishAndDrain(fx: Fixture) {
  await publisher.publish({
    type: "REQUEST_SUBMITTED",
    companyId: fx.companyId,
    requestId: fx.requestId,
  });
  await queue.onIdle();
}

describe("cancelled company: durable outbox", () => {
  it("leaves rows untouched and sends them after reopen", async () => {
    const fx = await seedCompany();
    await queueStaffEmail(fx);
    await cancel(fx);
    const [before] = await outboxRows(fx);

    await runOutbox();
    await runOutbox();

    expect(emailSend).not.toHaveBeenCalled();
    const [held] = await outboxRows(fx);
    expect(held).toEqual(before);
    expect(held.status).toBe("QUEUED");
    expect(held.attempts).toBe(0);

    await reopen(fx);
    await runOutbox();

    expect(emailedTo()).toEqual([fx.ownerEmail]);
    const [sent] = await outboxRows(fx);
    expect(sent.status).toBe("DELIVERED");
  });

  it("ends a portal link that expired meanwhile as DEAD with the reason", async () => {
    const fx = await seedCompany();
    const grant = await seedGrant(fx, new Date(Date.now() - 1000));
    await enqueueOutbox({
      companyId: fx.companyId,
      channel: "EMAIL",
      template: "PORTAL_LINK",
      payload: { grantId: grant.id, destination: fx.customerEmail },
      dedupeKey: `cm-${unique()}`,
    });
    await cancel(fx);
    await runOutbox();
    expect((await outboxRows(fx))[0].status).toBe("QUEUED");

    await reopen(fx);
    await runOutbox();

    const [row] = await outboxRows(fx);
    expect(row.status).toBe("DEAD");
    expect(row.lastError).toBe(
      "Portal grant is no longer active for link delivery",
    );
    expect(emailSend).not.toHaveBeenCalled();
  });
});

describe("cancelled company: in-memory messages", () => {
  it("drops staff email, SMS and push, and does not resume them", async () => {
    const fx = await seedCompany();
    await cancel(fx);

    await publishAndDrain(fx);
    await reopen(fx);
    await queue.onIdle();

    expect(emailSend).not.toHaveBeenCalled();
    expect(smsSend).not.toHaveBeenCalled();
    expect(pushSend).not.toHaveBeenCalled();
  });

  it("drops a portal link and audits the skip per channel", async () => {
    const fx = await seedCompany();
    const grant = await seedGrant(fx, new Date(Date.now() + DAY_MS));
    await cancel(fx);

    await sendPortalLink({
      companyId: fx.companyId,
      customerId: fx.customerId,
      grantId: grant.id,
      link: "https://portal.example.test/open#t=x",
      channels: ["SMS", "EMAIL"],
    });
    await queue.onIdle();

    expect(emailSend).not.toHaveBeenCalled();
    expect(smsSend).not.toHaveBeenCalled();
    const skipped = await audits(fx, "PORTAL_LINK_SKIPPED");
    expect(skipped.map((event) => event.metadata)).toEqual(
      expect.arrayContaining([
        { channel: "SMS", status: "SKIPPED_COMPANY_CANCELLED" },
        { channel: "EMAIL", status: "SKIPPED_COMPANY_CANCELLED" },
      ]),
    );
    expect(skipped).toHaveLength(2);
    expect(await audits(fx, "PORTAL_LINK_SENT")).toHaveLength(0);
  });

  it("drops a handshake code and audits the skip", async () => {
    const fx = await seedCompany();
    const job = await seedJob(fx);
    await cancel(fx);

    queueHandshake(job.id, job.handshakeVersion);
    await queue.onIdle();

    expect(emailSend).not.toHaveBeenCalled();
    expect(smsSend).not.toHaveBeenCalled();
    expect(await audits(fx, "HANDSHAKE_CODE_SKIPPED")).toHaveLength(1);
    expect(await audits(fx, "HANDSHAKE_CODE_SENT")).toHaveLength(0);
  });
});

describe("cancelled company: invoice reminders", () => {
  const sweep = async () => {
    await sweepReminders(new Date(), { intervalDays: 3, termsDays: 14 });
    await queue.onIdle();
  };

  it("neither flips OVERDUE nor reminds until the run after reopen", async () => {
    const fx = await seedCompany();
    const invoice = await seedPastDueInvoice(fx);
    await cancel(fx);
    const where = { invoiceId: invoice.id };

    await sweep();

    const held = await prisma.invoice.findUniqueOrThrow({
      where: { id: invoice.id },
    });
    expect(held.status).toBe("ISSUED");
    expect(await prisma.invoiceReminderClaim.count({ where })).toBe(0);
    expect(emailedTo()).not.toContain(fx.ownerEmail);

    await reopen(fx);
    await sweep();

    const picked = await prisma.invoice.findUniqueOrThrow({
      where: { id: invoice.id },
    });
    expect(picked.status).toBe("OVERDUE");
    expect(await prisma.invoiceReminderClaim.count({ where })).toBe(1);
    expect(emailedTo()).toContain(fx.ownerEmail);
  });
});

describe("account-security email", () => {
  it("still sends the reset code and changed notice while cancelled", async () => {
    const fx = await seedCompany();
    await cancel(fx);

    const asked = await request(app)
      .post("/api/v1/auth/forgot-password")
      .send({ email: fx.ownerEmail });
    expect(asked.status).toBe(200);
    await queue.onIdle();
    expect(emailedTo()).toEqual([fx.ownerEmail]);

    const text = (emailSend.mock.calls[0][0] as { text: string }).text;
    const code = text.match(/\b[A-Z0-9]{5}-[A-Z0-9]{5}\b/)?.[0];
    expect(code).toBeDefined();
    const reset = await request(app)
      .post("/api/v1/auth/reset-password")
      .send({ email: fx.ownerEmail, code, password: `${PASSWORD}-new` });
    expect(reset.status).toBe(200);
    await queue.onIdle();

    expect(emailedTo()).toEqual([fx.ownerEmail, fx.ownerEmail]);
  });
});

describe("tenant isolation", () => {
  it("keeps an active company sending while another is cancelled", async () => {
    const stopped = await seedCompany();
    const active = await seedCompany();
    await queueStaffEmail(stopped);
    await queueStaffEmail(active);
    const stoppedInvoice = await seedPastDueInvoice(stopped);
    const activeInvoice = await seedPastDueInvoice(active);
    const grant = await seedGrant(active, new Date(Date.now() + DAY_MS));
    const job = await seedJob(active);
    await cancel(stopped);

    await runOutbox();
    expect(emailedTo()).toEqual([active.ownerEmail]);
    expect((await outboxRows(active))[0].status).toBe("DELIVERED");
    expect((await outboxRows(stopped))[0].status).toBe("QUEUED");

    emailSend.mockClear();
    await publishAndDrain(stopped);
    await publishAndDrain(active);
    expect(emailedTo()).toEqual([active.ownerEmail]);
    expect(smsSend).toHaveBeenCalledTimes(1);
    expect(pushSend).toHaveBeenCalledTimes(1);

    emailSend.mockClear();
    await sendPortalLink({
      companyId: active.companyId,
      customerId: active.customerId,
      grantId: grant.id,
      link: "https://portal.example.test/open#t=y",
      channels: ["EMAIL"],
    });
    queueHandshake(job.id, job.handshakeVersion);
    await queue.onIdle();
    expect(emailedTo()).toEqual([active.customerEmail, active.customerEmail]);

    await sweepReminders(new Date(), { intervalDays: 3, termsDays: 14 });
    await queue.onIdle();
    const statusOf = async (id: string) =>
      (await prisma.invoice.findUniqueOrThrow({ where: { id } })).status;
    expect(await statusOf(activeInvoice.id)).toBe("OVERDUE");
    expect(await statusOf(stoppedInvoice.id)).toBe("ISSUED");
  });
});
