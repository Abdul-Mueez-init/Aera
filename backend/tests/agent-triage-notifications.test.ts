/**
 * Phase 3.3, Slice 1b - how a new agent request LOOKS to staff.
 *
 * The REQUEST_SUBMITTED email, push and SMS now carry a label:
 *   SAFETY CALL - priority URGENT and the agent recorded triage SAFETY;
 *   URGENT      - priority URGENT (agent URGENT, or staff-set);
 *   (none)      - everything else, whose text is byte-for-byte what it was.
 * Only REQUEST_SUBMITTED is labelled; replies and status changes are not. The
 * label never outruns the data: a request whose priority was lowered after the
 * call is not labelled, and a NORMAL-triaged request raised to URGENT by staff
 * reads URGENT, never SAFETY. A request from another company yields nothing.
 *
 * Requests are created through the real agent route (the notification publish
 * is mocked), so the CREATED event metadata is the one production writes.
 */
import request from "supertest";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

process.env.AGENT_API_ENABLED = "true";

type App = ReturnType<(typeof import("../src/app.js"))["buildApp"]>;
type Prisma = (typeof import("../src/db/prisma.js"))["prisma"];
type Credentials = typeof import("../src/modules/agent/agent.credentials.js");
type Publisher =
  (typeof import("../src/modules/notifications/notification.port.js"))["notificationPublisher"];
type Email = typeof import("../src/modules/notifications/email-templates.js");
type Push = typeof import("../src/modules/notifications/push-messages.js");
type Sms = typeof import("../src/modules/notifications/sms-messages.js");

let app: App;
let prisma: Prisma;
let credentials: Credentials;
let publisher: Publisher;
let email: Email;
let push: Push;
let sms: Sms;

beforeAll(async () => {
  app = (await import("../src/app.js")).buildApp();
  prisma = (await import("../src/db/prisma.js")).prisma;
  credentials = await import("../src/modules/agent/agent.credentials.js");
  const notifications = await import(
    "../src/modules/notifications/notification.port.js"
  );
  publisher = notifications.notificationPublisher;
  email = await import("../src/modules/notifications/email-templates.js");
  push = await import("../src/modules/notifications/push-messages.js");
  sms = await import("../src/modules/notifications/sms-messages.js");
}, 120_000);

afterEach(() => {
  vi.restoreAllMocks();
});

function suffix(label: string) {
  return `${label}-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
}

function uniqueNumber() {
  const digits = String(Math.floor(Math.random() * 10_000_000)).padStart(
    7,
    "0",
  );
  return `+1555${digits}`;
}

interface Shop {
  companyId: string;
  number: string;
  key: string;
}

async function createShop(label: string): Promise<Shop> {
  const id = suffix(label);
  const number = uniqueNumber();
  const company = await prisma.company.create({
    data: {
      name: `Shop ${id}`,
      slug: `shop-${id}`,
      timezone: "UTC",
      agentPhoneE164: number,
    },
    select: { id: true },
  });
  const credential = await credentials.issueAgentCredential({
    companyId: company.id,
    label,
  });
  return { companyId: company.id, number, key: credential.key };
}

/** One request through the real route; returns its id. Number 1 in a fresh shop. */
async function createRequest(shop: Shop, triage?: string): Promise<string> {
  vi.spyOn(publisher, "publish").mockResolvedValue(undefined);
  const response = await request(app)
    .post("/api/v1/agent/requests")
    .set("Authorization", `Bearer ${shop.key}`)
    .send({
      dialledNumber: shop.number,
      callId: suffix("call"),
      caller: { firstName: "Maria", lastName: "Lopez", phone: "+15551234567" },
      address: { line1: "12 Elm St", city: "Austin", countryCode: "US" },
      issue: {
        summary: "No cooling",
        description: "The AC blows warm air since this morning",
        category: "AC repair",
      },
      triage,
    });
  expect(response.status).toBe(201);
  return response.body.data.requestId as string;
}

type EventType =
  | "REQUEST_SUBMITTED"
  | "REQUEST_INFO_PROVIDED"
  | "REQUEST_STATUS_CHANGED";

async function render(shop: Shop, requestId: string, type: EventType) {
  const event = { type, companyId: shop.companyId, requestId };
  return {
    email: await email.buildNotificationEmail(event, {
      email: "owner@example.test",
      firstName: "Olive",
    }),
    push: await push.buildPushMessage(event),
    sms: await sms.buildSmsMessage(event),
  };
}

describe("REQUEST_SUBMITTED labels", () => {
  it("labels a SAFETY call on email, push and SMS", async () => {
    const shop = await createShop("n-safety");
    const id = await createRequest(shop, "SAFETY");

    const out = await render(shop, id, "REQUEST_SUBMITTED");

    expect(out.email?.subject).toBe("SAFETY CALL: service request #1");
    expect(out.email?.text).toContain("Call the customer back right away");
    expect(out.email?.text).toContain("No arrival time has been promised");
    expect(out.email?.html).toContain("SAFETY CALL");
    expect(out.push?.title).toBe("SAFETY CALL: request #1");
    expect(out.push?.body).toBe("No cooling — Maria Lopez — call back now");
    expect(out.sms?.body).toBe(
      "Aera: SAFETY CALL, new service request #1 — No cooling (Maria Lopez). Call the customer back now.",
    );
  });

  it("labels an URGENT call URGENT, and never SAFETY", async () => {
    const shop = await createShop("n-urgent");
    const id = await createRequest(shop, "URGENT");

    const out = await render(shop, id, "REQUEST_SUBMITTED");

    expect(out.email?.subject).toBe("URGENT: new service request #1");
    expect(out.email?.text).toContain("Marked urgent");
    expect(out.push?.title).toBe("URGENT: new request #1");
    expect(out.push?.body).toBe("No cooling — Maria Lopez");
    expect(out.sms?.body).toBe(
      "Aera: URGENT new service request #1 — No cooling (Maria Lopez).",
    );
    const everything = JSON.stringify(out);
    expect(everything).not.toContain("SAFETY");
    expect(everything).not.toContain("call back now");
  });

  it.each([undefined, "NORMAL"])(
    "leaves a normal call exactly as before (triage %s)",
    async (triage) => {
      const shop = await createShop("n-normal");
      const id = await createRequest(shop, triage);

      const out = await render(shop, id, "REQUEST_SUBMITTED");

      expect(out.email?.subject).toBe("New service request #1");
      expect(out.email?.text).toBe(
        "New service request #1\n\nNo cooling — Maria Lopez.\nStatus: submitted.",
      );
      expect(out.push).toMatchObject({
        title: "New service request #1",
        body: "No cooling — Maria Lopez",
      });
      expect(out.sms?.body).toBe(
        "Aera: New service request #1 — No cooling (Maria Lopez).",
      );
    },
  );
});

describe("only a new request is labelled", () => {
  it.each([
    ["REQUEST_INFO_PROVIDED", "Customer replied on request #1"],
    ["REQUEST_STATUS_CHANGED", "Service request #1 updated"],
  ] as const)("%s on a SAFETY request reads as before", async (type, title) => {
    const shop = await createShop("n-other");
    const id = await createRequest(shop, "SAFETY");

    const out = await render(shop, id, type);

    expect(out.email?.subject).toBe(title);
    expect(out.push?.title).toBe(title);
    const everything = JSON.stringify(out);
    expect(everything).not.toContain("SAFETY");
    expect(everything).not.toContain("URGENT");
    expect(everything).not.toContain("Marked urgent");
  });
});

describe("the label never outruns the data", () => {
  it("does not label a request whose priority was lowered after the call", async () => {
    const shop = await createShop("n-lowered");
    const id = await createRequest(shop, "SAFETY");
    await prisma.serviceRequest.update({
      where: { id },
      data: { priority: "NORMAL" },
    });

    const out = await render(shop, id, "REQUEST_SUBMITTED");

    expect(out.email?.subject).toBe("New service request #1");
    expect(out.push?.title).toBe("New service request #1");
    expect(out.sms?.body).toBe(
      "Aera: New service request #1 — No cooling (Maria Lopez).",
    );
  });

  it("reads URGENT, not SAFETY, when staff raise a NORMAL request", async () => {
    const shop = await createShop("n-raised");
    const id = await createRequest(shop, "NORMAL");
    await prisma.serviceRequest.update({
      where: { id },
      data: { priority: "URGENT" },
    });

    const out = await render(shop, id, "REQUEST_SUBMITTED");

    expect(out.email?.subject).toBe("URGENT: new service request #1");
    expect(JSON.stringify(out)).not.toContain("SAFETY");
  });

  it("does not label HIGH or LOW priority", async () => {
    const shop = await createShop("n-high");
    const id = await createRequest(shop, "SAFETY");
    for (const priority of ["HIGH", "LOW"] as const) {
      await prisma.serviceRequest.update({ where: { id }, data: { priority } });
      const out = await render(shop, id, "REQUEST_SUBMITTED");
      expect(out.email?.subject, priority).toBe("New service request #1");
    }
  });

  it("returns nothing for a request that belongs to another company", async () => {
    const shopA = await createShop("n-tenant-a");
    const shopB = await createShop("n-tenant-b");
    const id = await createRequest(shopA, "SAFETY");

    const out = await render(shopB, id, "REQUEST_SUBMITTED");

    expect(out).toEqual({ email: null, push: null, sms: null });
  });
});
