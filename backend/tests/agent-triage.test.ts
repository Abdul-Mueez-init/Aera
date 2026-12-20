/**
 * Phase 3.3, Slice 1 - emergency triage on the agent's request write.
 *
 * Proves, on BOTH write routes (POST /agent/requests and the Retell adapter
 * POST /agent/retell/requests, which share one service):
 *  - `triage` is a closed enum (SAFETY / URGENT / NORMAL): anything else is a
 *    422 VALIDATION_FAILED naming `triage` and writes nothing, and `priority`
 *    is still refused as an unknown key, so the model cannot pick a priority;
 *  - the SERVER maps the level: SAFETY and URGENT -> priority URGENT, NORMAL
 *    (or omitted) -> priority NORMAL;
 *  - the level is recorded on the request's CREATED event and on the
 *    AgentAction audit row, and is logged, without caller details;
 *  - the existing REQUEST_SUBMITTED notification fires exactly once per created
 *    request at every level, and a replay (a retry, or 6 parallel posts) never
 *    fires it again;
 *  - a retry that changes the level is AGENT_CALL_ID_REUSED and changes
 *    nothing, an omitted triage equals an explicit NORMAL, and the 3.1
 *    guards (cancelled company, dialled-number pinning) are unchanged.
 *
 * The notification is observed through a spy on notificationPublisher.publish,
 * which is mocked to resolve: nothing is actually delivered.
 */
import request from "supertest";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

process.env.AGENT_API_ENABLED = "true";

type App = ReturnType<(typeof import("../src/app.js"))["buildApp"]>;
type Prisma = (typeof import("../src/db/prisma.js"))["prisma"];
type Credentials = typeof import("../src/modules/agent/agent.credentials.js");
type Logger = (typeof import("../src/common/logger.js"))["logger"];
type Publisher =
  (typeof import("../src/modules/notifications/notification.port.js"))["notificationPublisher"];

let app: App;
let prisma: Prisma;
let credentials: Credentials;
let logger: Logger;
let publisher: Publisher;

beforeAll(async () => {
  app = (await import("../src/app.js")).buildApp();
  prisma = (await import("../src/db/prisma.js")).prisma;
  credentials = await import("../src/modules/agent/agent.credentials.js");
  logger = (await import("../src/common/logger.js")).logger;
  const notifications = await import(
    "../src/modules/notifications/notification.port.js"
  );
  publisher = notifications.notificationPublisher;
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
  credentialId: string;
}

async function createShop(options: {
  label: string;
  cancelled?: boolean;
}): Promise<Shop> {
  const id = suffix(options.label);
  const number = uniqueNumber();
  const company = await prisma.company.create({
    data: {
      name: `Shop ${id}`,
      slug: `shop-${id}`,
      timezone: "UTC",
      agentPhoneE164: number,
      cancelledAt: options.cancelled ? new Date() : null,
    },
    select: { id: true },
  });
  const credential = await credentials.issueAgentCredential({
    companyId: company.id,
    label: options.label,
  });
  return {
    companyId: company.id,
    number,
    key: credential.key,
    credentialId: credential.id,
  };
}

/** Starts a publish spy that resolves, so no notification is really delivered. */
function spyOnPublish() {
  return vi.spyOn(publisher, "publish").mockResolvedValue(undefined);
}

type Body = Record<string, unknown>;

const CALLER = { firstName: "Maria", lastName: "Lopez" };
const ADDRESS = {
  line1: "12 Elm St",
  city: "Austin",
  postalCode: "78701",
  countryCode: "US",
};
const ISSUE = {
  summary: "Gas smell",
  description: "There is a smell of gas near the furnace",
  category: "Furnace",
};

interface Send {
  callId?: string;
  /** `undefined` leaves the key out of the body. Any other value is sent as given. */
  triage?: unknown;
  /** Extra keys merged into the body (direct route) or into `args` (Retell). */
  extra?: Body;
  /** Dialled number override (direct route and Retell `call.to_number`). */
  dialled?: string;
}

interface Route {
  name: string;
  send: (shop: Shop, key: string | undefined, options: Send) => request.Test;
}

function authorize(call: request.Test, key: string | undefined) {
  return key === undefined ? call : call.set("Authorization", `Bearer ${key}`);
}

const ROUTES: Route[] = [
  {
    name: "POST /agent/requests",
    send: (shop, key, options) => {
      const call = request(app).post("/api/v1/agent/requests");
      return authorize(call, key).send({
        dialledNumber: options.dialled ?? shop.number,
        callId: options.callId ?? suffix("call"),
        caller: { ...CALLER, phone: "+15551234567" },
        address: ADDRESS,
        issue: ISSUE,
        triage: options.triage,
        ...options.extra,
      });
    },
  },
  {
    name: "POST /agent/retell/requests",
    send: (shop, key, options) => {
      const call = request(app).post("/api/v1/agent/retell/requests");
      return authorize(call, key).send({
        name: "create_service_request",
        args: {
          caller: CALLER,
          address: ADDRESS,
          issue: ISSUE,
          triage: options.triage,
          ...options.extra,
        },
        call: {
          call_id: options.callId ?? suffix("call"),
          call_type: "phone_call",
          from_number: "+15551234567",
          to_number: options.dialled ?? shop.number,
        },
      });
    },
  },
];

async function counts(companyId: string) {
  const where = { companyId };
  return {
    customers: await prisma.customer.count({ where }),
    addresses: await prisma.serviceAddress.count({ where }),
    requests: await prisma.serviceRequest.count({ where }),
    events: await prisma.serviceRequestEvent.count({ where }),
    equipment: await prisma.equipment.count({ where }),
    actions: await prisma.agentAction.count({ where }),
    jobs: await prisma.job.count({ where }),
    holds: await prisma.appointmentHold.count({ where }),
  };
}

const NOTHING = {
  customers: 0,
  addresses: 0,
  requests: 0,
  events: 0,
  equipment: 0,
  actions: 0,
  jobs: 0,
  holds: 0,
};

describe.each(ROUTES)("agent triage on $name", (route) => {
  describe("the server maps the level to a priority and records it", () => {
    it.each([
      ["SAFETY", "SAFETY", "URGENT"],
      ["URGENT", "URGENT", "URGENT"],
      ["NORMAL", "NORMAL", "NORMAL"],
      ["omitted", undefined, "NORMAL"],
    ] as const)(
      "triage level: %s",
      async (_label, triage, expectedPriority) => {
        const shop = await createShop({ label: "t-map" });
        const publish = spyOnPublish();

        const response = await route.send(shop, shop.key, { triage });

        expect(response.status).toBe(201);
        // The response shape is the 3.1 one: triage is not echoed.
        expect(Object.keys(response.body.data).sort()).toEqual([
          "customer",
          "replayed",
          "requestId",
          "requestNumber",
          "unitRecorded",
        ]);
        const level = triage ?? "NORMAL";

        const saved = await prisma.serviceRequest.findUniqueOrThrow({
          where: { id: response.body.data.requestId },
        });
        expect(saved).toMatchObject({
          companyId: shop.companyId,
          priority: expectedPriority,
          status: "SUBMITTED",
          source: "PHONE",
          requiresInspection: false,
          budgetMinMinor: null,
          budgetMaxMinor: null,
        });

        const event = await prisma.serviceRequestEvent.findFirstOrThrow({
          where: { requestId: saved.id },
        });
        expect(event.metadata).toEqual({
          via: "AGENT",
          credentialId: shop.credentialId,
          triage: level,
        });
        const action = await prisma.agentAction.findFirstOrThrow({
          where: { companyId: shop.companyId, requestId: saved.id },
        });
        expect(action.metadata).toEqual({ triage: level });

        // Nothing but the request was created: still a request, not a booking.
        expect(await counts(shop.companyId)).toMatchObject({
          requests: 1,
          events: 1,
          actions: 1,
          jobs: 0,
          holds: 0,
        });
        expect(publish).toHaveBeenCalledTimes(1);
      },
    );

    it("logs the level without caller details", async () => {
      const shop = await createShop({ label: "t-log" });
      spyOnPublish();
      const info = vi.spyOn(logger, "info");

      const response = await route.send(shop, shop.key, { triage: "SAFETY" });
      expect(response.status).toBe(201);

      const writes = info.mock.calls.filter(
        (call) => call[1] === "Agent write",
      );
      expect(writes).toHaveLength(1);
      expect(writes[0][0]).toMatchObject({ triage: "SAFETY", replayed: false });
      const logged = JSON.stringify(info.mock.calls);
      for (const secret of [
        "Maria",
        "Lopez",
        "5551234567",
        "Elm St",
        "smell of gas",
        shop.key,
      ]) {
        expect(logged).not.toContain(secret);
      }
    });
  });

  describe("triage is a closed enum and never a priority", () => {
    it.each([
      ["unknown word", "EMERGENCY"],
      ["lower case", "urgent"],
      ["mixed case", "Safety"],
      ["a priority value", "HIGH"],
      ["empty", ""],
      ["padded", " URGENT"],
      ["number", 1],
      ["boolean", true],
      ["array", ["URGENT"]],
      ["object", { level: "URGENT" }],
    ])("refuses %s with a 422 and writes nothing", async (_label, triage) => {
      const shop = await createShop({ label: "t-invalid" });
      const publish = spyOnPublish();

      const response = await route.send(shop, shop.key, { triage });

      expect(response.status).toBe(422);
      expect(response.body.error.code).toBe("VALIDATION_FAILED");
      expect(response.body.error.message).toContain("triage");
      expect(await counts(shop.companyId)).toEqual(NOTHING);
      expect(publish).not.toHaveBeenCalled();
    });

    it("still refuses a priority key, with or without a valid triage", async () => {
      const shop = await createShop({ label: "t-priority" });
      const publish = spyOnPublish();

      for (const triage of [undefined, "SAFETY", "NORMAL"] as const) {
        const response = await route.send(shop, shop.key, {
          triage,
          extra: { priority: "LOW" },
        });
        expect(response.status, String(triage)).toBe(422);
        expect(response.body.error.code).toBe("VALIDATION_FAILED");
        expect(response.body.error.message).toContain("priority");
      }
      expect(await counts(shop.companyId)).toEqual(NOTHING);
      expect(publish).not.toHaveBeenCalled();
    });
  });

  describe("the staff notification", () => {
    it.each(["SAFETY", "URGENT", "NORMAL"] as const)(
      "publishes REQUEST_SUBMITTED once for %s, and never again on a replay",
      async (triage) => {
        const shop = await createShop({ label: "t-notify" });
        const publish = spyOnPublish();
        const callId = suffix("call-notify");

        const first = await route.send(shop, shop.key, { callId, triage });
        expect(first.status).toBe(201);
        expect(publish).toHaveBeenCalledTimes(1);
        expect(publish).toHaveBeenCalledWith({
          type: "REQUEST_SUBMITTED",
          companyId: shop.companyId,
          requestId: first.body.data.requestId,
        });

        const second = await route.send(shop, shop.key, { callId, triage });
        expect(second.status).toBe(200);
        expect(second.body.data).toEqual({ ...first.body.data, replayed: true });
        expect(publish).toHaveBeenCalledTimes(1);
        expect(await counts(shop.companyId)).toMatchObject({
          requests: 1,
          events: 1,
          actions: 1,
        });
      },
    );

    it("fires once, not once per parallel post, for one SAFETY call", async () => {
      const shop = await createShop({ label: "t-parallel" });
      const publish = spyOnPublish();
      const callId = suffix("call-parallel");

      const responses = await Promise.all(
        Array.from({ length: 6 }, () =>
          route.send(shop, shop.key, { callId, triage: "SAFETY" }),
        ),
      );

      expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
      expect(responses.filter((r) => r.status === 200)).toHaveLength(5);
      expect(publish).toHaveBeenCalledTimes(1);
      const saved = await prisma.serviceRequest.findMany({
        where: { companyId: shop.companyId },
      });
      expect(saved).toHaveLength(1);
      expect(saved[0].priority).toBe("URGENT");
    });
  });

  describe("idempotency", () => {
    it("treats an omitted triage and an explicit NORMAL as the same call", async () => {
      const shop = await createShop({ label: "t-same" });
      spyOnPublish();
      const callId = suffix("call-same");

      const first = await route.send(shop, shop.key, { callId });
      const second = await route.send(shop, shop.key, {
        callId,
        triage: "NORMAL",
      });

      expect(first.status).toBe(201);
      expect(second.status).toBe(200);
      expect(second.body.data.requestId).toBe(first.body.data.requestId);
    });

    it.each([
      ["NORMAL", "SAFETY", "NORMAL"],
      ["SAFETY", "NORMAL", "URGENT"],
      ["URGENT", "SAFETY", "URGENT"],
    ] as const)(
      "a retry that changes the level %s -> %s is a reused callId and changes nothing",
      async (original, changed, priorityStaysAt) => {
        const shop = await createShop({ label: "t-reused" });
        const publish = spyOnPublish();
        const callId = suffix("call-reused");

        const first = await route.send(shop, shop.key, {
          callId,
          triage: original,
        });
        expect(first.status).toBe(201);
        const before = await counts(shop.companyId);

        const reused = await route.send(shop, shop.key, {
          callId,
          triage: changed,
        });
        expect(reused.status).toBe(422);
        expect(reused.body.error.code).toBe("AGENT_CALL_ID_REUSED");

        expect(await counts(shop.companyId)).toEqual(before);
        const saved = await prisma.serviceRequest.findUniqueOrThrow({
          where: { id: first.body.data.requestId },
        });
        expect(saved.priority).toBe(priorityStaysAt);
        expect(publish).toHaveBeenCalledTimes(1);
      },
    );
  });

  describe("the 3.1 guards are unchanged", () => {
    it("refuses a SAFETY request for a cancelled company: nothing written, nothing notified", async () => {
      const shop = await createShop({ label: "t-cancelled", cancelled: true });
      const publish = spyOnPublish();

      const response = await route.send(shop, shop.key, { triage: "SAFETY" });

      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe("COMPANY_CANCELLED");
      expect(await counts(shop.companyId)).toEqual(NOTHING);
      expect(publish).not.toHaveBeenCalled();
    });

    it("pins the dialled number to the key's company: a SAFETY request for another shop's number is one 404", async () => {
      const shopA = await createShop({ label: "t-pin-a" });
      const shopB = await createShop({ label: "t-pin-b" });
      const publish = spyOnPublish();

      const wrongShop = await route.send(shopA, shopA.key, {
        triage: "SAFETY",
        dialled: shopB.number,
      });
      const unknownNumber = await route.send(shopA, shopA.key, {
        triage: "SAFETY",
        dialled: uniqueNumber(),
      });

      expect(wrongShop.status).toBe(404);
      expect({
        status: unknownNumber.status,
        body: unknownNumber.body,
      }).toEqual({ status: wrongShop.status, body: wrongShop.body });
      expect(await counts(shopA.companyId)).toEqual(NOTHING);
      expect(await counts(shopB.companyId)).toEqual(NOTHING);
      expect(publish).not.toHaveBeenCalled();
    });

    it("gives a bad key the one 401 even with a SAFETY triage", async () => {
      const shop = await createShop({ label: "t-401" });
      const publish = spyOnPublish();

      const response = await route.send(shop, "not-a-key", {
        triage: "SAFETY",
      });

      expect(response.status).toBe(401);
      expect(await counts(shop.companyId)).toEqual(NOTHING);
      expect(publish).not.toHaveBeenCalled();
    });
  });
});

describe("agent triage: Retell null handling", () => {
  it("drops a null triage like any other null optional, so it means NORMAL", async () => {
    const shop = await createShop({ label: "t-null" });
    spyOnPublish();

    const response = await ROUTES[1].send(shop, shop.key, { triage: null });

    expect(response.status).toBe(201);
    const saved = await prisma.serviceRequest.findUniqueOrThrow({
      where: { id: response.body.data.requestId },
    });
    expect(saved.priority).toBe("NORMAL");
  });

  it("refuses a null triage on the fixed 3.1 route: it is not an enum value", async () => {
    const shop = await createShop({ label: "t-null-direct" });
    spyOnPublish();

    const response = await ROUTES[0].send(shop, shop.key, { triage: null });

    expect(response.status).toBe(422);
    expect(response.body.error.message).toContain("triage");
    expect(await counts(shop.companyId)).toEqual(NOTHING);
  });
});
