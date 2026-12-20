/**
 * Phase 3.2, Batch B - POST /api/v1/agent/retell/requests: the Retell
 * envelope adapter.
 *
 * Proves: the call id, dialled number and caller phone come ONLY from the
 * platform's `call` object, never from the model's `args` (a model-supplied
 * copy is a 422 naming the key, and a top-level copy is ignored); the
 * envelope is strict where the model writes (`args`) and tolerant where the
 * platform writes (`call`, extra top-level fields, `name`, nulls for optional
 * fields); a withheld or non-E.164 caller number refuses the request rather
 * than storing a made-up one; auth, tenant pinning, the cancelled-company
 * gate, the daily cap and ONE shared per-credential write limit are the 3.1
 * ones; a retry replays (also under parallel posts, and across both routes);
 * a reused call id is refused; and nothing about the caller reaches a log
 * line or the response. The fixed 3.1 contract is also shown to still refuse
 * an envelope.
 *
 * The disabled-flag contract for this route is in agent-disabled.test.ts.
 */
import request from "supertest";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

process.env.AGENT_API_ENABLED = "true";

type App = ReturnType<(typeof import("../src/app.js"))["buildApp"]>;
type Prisma = (typeof import("../src/db/prisma.js"))["prisma"];
type Credentials = typeof import("../src/modules/agent/agent.credentials.js");
type Logger = (typeof import("../src/common/logger.js"))["logger"];

let app: App;
let prisma: Prisma;
let credentials: Credentials;
let logger: Logger;

beforeAll(async () => {
  app = (await import("../src/app.js")).buildApp();
  prisma = (await import("../src/db/prisma.js")).prisma;
  credentials = await import("../src/modules/agent/agent.credentials.js");
  logger = (await import("../src/common/logger.js")).logger;
}, 120_000);

afterEach(() => {
  vi.restoreAllMocks();
});

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const TRANSCRIPT = "Maria said her AC is broken and she lives on Elm Street";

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
  number: string | null;
  key: string;
  credentialId: string;
}

async function createShop(options: {
  label: string;
  number?: string | null;
  cancelled?: boolean;
}): Promise<Shop> {
  const id = suffix(options.label);
  const number = options.number === undefined ? uniqueNumber() : options.number;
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

type Body = Record<string, unknown>;

/**
 * A Retell-shaped envelope. `args` and `call` override their defaults key by
 * key (an `undefined` value removes the key); `top` adds top-level fields.
 */
function envelope(
  shop: Shop,
  options: {
    callId?: string;
    from?: string;
    args?: Body;
    call?: Body;
    top?: Body;
  } = {},
): Body {
  return {
    name: "create_service_request",
    args: {
      caller: { firstName: "Maria", lastName: "Lopez" },
      address: {
        line1: "12 Elm St",
        city: "Austin",
        postalCode: "78701",
        countryCode: "US",
      },
      issue: {
        summary: "No cooling",
        description: "The AC blows warm air since this morning",
        category: "AC repair",
      },
      ...options.args,
    },
    call: {
      call_id: options.callId ?? "call_retell_default",
      call_type: "phone_call",
      direction: "inbound",
      agent_id: "agent_test",
      call_status: "ongoing",
      from_number: options.from ?? "+15551234567",
      to_number: shop.number,
      transcript: TRANSCRIPT,
      transcript_object: [{ role: "user", content: TRANSCRIPT }],
      metadata: {},
      retell_llm_dynamic_variables: {},
      start_timestamp: Date.now(),
      ...options.call,
    },
    ...options.top,
  };
}

const REQUEST_ID = "agent-retell-test-request";

function post(key: string | undefined, body: unknown) {
  const call = request(app)
    .post("/api/v1/agent/retell/requests")
    .set("x-request-id", REQUEST_ID);
  return (
    key === undefined ? call : call.set("Authorization", `Bearer ${key}`)
  ).send(body as object);
}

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

describe("retell adapter: authentication and pinning", () => {
  it("gives one identical 401 for every bad credential", async () => {
    const shop = await createShop({ label: "r-auth" });
    const revoked = await credentials.issueAgentCredential({
      companyId: shop.companyId,
      label: "revoked",
    });
    await credentials.revokeAgentCredential(shop.companyId, revoked.id);

    const outcomes = [];
    for (const key of [
      undefined,
      "not-a-key",
      credentials.generateAgentKey(),
      revoked.key,
    ]) {
      const response = await post(key, envelope(shop));
      outcomes.push({ status: response.status, body: response.body });
    }
    expect(outcomes[0].status).toBe(401);
    for (const outcome of outcomes) expect(outcome).toEqual(outcomes[0]);
    expect(await counts(shop.companyId)).toEqual(NOTHING);
  });

  it("pins call.to_number to the key's company: every miss is one 404 and writes nothing", async () => {
    const shopA = await createShop({ label: "r-pin-a" });
    const shopB = await createShop({ label: "r-pin-b" });
    const noNumber = await createShop({ label: "r-pin-none", number: null });

    const outcomes = [];
    for (const attempt of [
      { key: shopA.key, to: uniqueNumber() },
      { key: shopA.key, to: shopB.number },
      { key: noNumber.key, to: shopA.number },
    ]) {
      const response = await post(
        attempt.key,
        envelope(shopA, { call: { to_number: attempt.to } }),
      );
      outcomes.push({ status: response.status, body: response.body });
    }
    expect(outcomes[0].status).toBe(404);
    for (const outcome of outcomes) expect(outcome).toEqual(outcomes[0]);

    // A phone number that is missing or malformed is a 422 about the request
    // text only (a dashboard WEB test call has no phone numbers at all).
    const missing = await post(
      shopA.key,
      envelope(shopA, { call: { to_number: undefined } }),
    );
    expect(missing.status).toBe(422);
    expect(missing.body.error.message).toContain("call.to_number is required");
    const malformed = await post(
      shopA.key,
      envelope(shopA, { call: { to_number: "5551234567" } }),
    );
    expect(malformed.status).toBe(422);
    expect(malformed.body.error.message).toContain("call.to_number");

    for (const shop of [shopA, shopB, noNumber]) {
      expect(await counts(shop.companyId)).toEqual(NOTHING);
    }
  });
});

describe("retell adapter: creating the request", () => {
  it("creates customer, address, request, event and audit row from the call, and says nothing about the caller", async () => {
    const shop = await createShop({ label: "r-happy" });
    const start = new Date(Date.now() + DAY_MS);
    const window = {
      startsAt: start.toISOString(),
      endsAt: new Date(start.getTime() + 2 * HOUR_MS).toISOString(),
    };
    const info = vi.spyOn(logger, "info");

    const response = await post(
      shop.key,
      envelope(shop, {
        callId: "call_retell_happy",
        from: "+15551234567",
        args: { preferredWindow: window },
      }),
    );

    expect(response.status).toBe(201);
    expect(Object.keys(response.body.data).sort()).toEqual([
      "customer",
      "replayed",
      "requestId",
      "requestNumber",
      "unitRecorded",
    ]);
    expect(response.body.data).toMatchObject({
      requestNumber: 1,
      customer: "NEW",
      unitRecorded: false,
      replayed: false,
    });
    const text = JSON.stringify(response.body);
    for (const secret of ["Maria", "Lopez", "5551234567", "Elm", TRANSCRIPT]) {
      expect(text).not.toContain(secret);
    }

    const saved = await prisma.serviceRequest.findUniqueOrThrow({
      where: { id: response.body.data.requestId },
      include: { customer: true, serviceAddress: true },
    });
    expect(saved).toMatchObject({
      companyId: shop.companyId,
      source: "PHONE",
      priority: "NORMAL",
      status: "SUBMITTED",
      title: "No cooling",
      serviceCategory: "AC repair",
      requiresInspection: false,
      budgetMinMinor: null,
      budgetMaxMinor: null,
    });
    expect(saved.preferredWindows).toEqual([window]);
    // The phone is the platform's call.from_number.
    expect(saved.customer).toMatchObject({
      firstName: "Maria",
      lastName: "Lopez",
      phone: "+15551234567",
    });

    // The audit row carries the platform's call id and this credential.
    const action = await prisma.agentAction.findFirstOrThrow({
      where: { companyId: shop.companyId },
    });
    expect(action).toMatchObject({
      action: "CREATE_REQUEST",
      callId: "call_retell_happy",
      credentialId: shop.credentialId,
      requestId: saved.id,
    });

    // A preference, not a booking.
    expect(await counts(shop.companyId)).toEqual({
      customers: 1,
      addresses: 1,
      requests: 1,
      events: 1,
      equipment: 0,
      actions: 1,
      jobs: 0,
      holds: 0,
    });

    expect(
      info.mock.calls.some(
        (entry) =>
          entry[1] === "Agent write" &&
          JSON.stringify(entry[0]).includes("POST /agent/retell/requests"),
      ),
    ).toBe(true);
    const logged = JSON.stringify(info.mock.calls);
    for (const secret of [
      "Maria",
      "Lopez",
      "5551234567",
      "Elm St",
      "Elm Street",
      TRANSCRIPT,
      shop.key,
    ]) {
      expect(logged).not.toContain(secret);
    }
  });

  it("records a full unit as Equipment through the same service", async () => {
    const shop = await createShop({ label: "r-unit" });
    const response = await post(
      shop.key,
      envelope(shop, {
        callId: "call_retell_unit",
        args: { unit: { type: "AC", make: "Carrier", model: "24ACC636" } },
      }),
    );
    expect(response.status).toBe(201);
    expect(response.body.data.unitRecorded).toBe(true);
    expect(
      await prisma.equipment.count({ where: { companyId: shop.companyId } }),
    ).toBe(1);
  });
});

describe("retell adapter: the platform's call, not the model's args", () => {
  it("refuses every model-supplied copy of a platform value, or a field the agent may not set, and writes nothing", async () => {
    const shop = await createShop({ label: "r-spoof" });
    const other = await createShop({ label: "r-spoof-other" });

    const spoofed: Array<{ label: string; body: Body; mentions: string }> = [
      {
        label: "callId in args",
        body: envelope(shop, { args: { callId: "model-made-up" } }),
        mentions: "callId",
      },
      {
        label: "dialledNumber in args",
        body: envelope(shop, { args: { dialledNumber: other.number } }),
        mentions: "dialledNumber",
      },
      {
        label: "caller phone in args",
        body: envelope(shop, {
          args: {
            caller: {
              firstName: "Maria",
              lastName: "Lopez",
              phone: "+15559998888",
            },
          },
        }),
        mentions: "phone",
      },
      {
        label: "priority in args",
        body: envelope(shop, { args: { priority: "URGENT" } }),
        mentions: "priority",
      },
      {
        label: "price in args",
        body: envelope(shop, { args: { budget: { maxMinor: 1 } } }),
        mentions: "budget",
      },
    ];
    for (const attempt of spoofed) {
      const response = await post(shop.key, attempt.body);
      expect(response.status, attempt.label).toBe(422);
      expect(response.body.error.code, attempt.label).toBe("VALIDATION_FAILED");
      expect(response.body.error.message, attempt.label).toContain(
        attempt.mentions,
      );
    }
    for (const any of [shop, other]) {
      expect(await counts(any.companyId)).toEqual(NOTHING);
    }
  });

  it("ignores a top-level dialledNumber/callId/phone: the pin and the call id are the call's", async () => {
    const shopA = await createShop({ label: "r-top-a" });
    const shopB = await createShop({ label: "r-top-b" });

    const response = await post(
      shopA.key,
      envelope(shopA, {
        callId: "call_retell_top",
        top: {
          dialledNumber: shopB.number,
          callId: "top-level-made-up",
          phone: "+15559998888",
        },
      }),
    );
    expect(response.status).toBe(201);

    const action = await prisma.agentAction.findFirstOrThrow({
      where: { companyId: shopA.companyId },
    });
    expect(action.callId).toBe("call_retell_top");
    const customer = await prisma.customer.findFirstOrThrow({
      where: { companyId: shopA.companyId },
    });
    expect(customer.phone).toBe("+15551234567");
    expect(await counts(shopB.companyId)).toEqual(NOTHING);
  });

  it("refuses the request, writing nothing, when the platform gave no usable caller number", async () => {
    const shop = await createShop({ label: "r-nocaller" });
    for (const from of [
      undefined,
      null,
      "",
      "anonymous",
      "unknown",
      "5551234567",
      "+0123",
    ]) {
      const response = await post(
        shop.key,
        envelope(shop, {
          callId: "call_retell_nocaller",
          call: { from_number: from },
        }),
      );
      expect(response.status, String(from)).toBe(422);
      expect(response.body.error.code, String(from)).toBe(
        "AGENT_CALLER_NUMBER_UNAVAILABLE",
      );
    }
    expect(await counts(shop.companyId)).toEqual(NOTHING);
  });
});

describe("retell adapter: envelope strictness and tolerance", () => {
  it("rejects a malformed envelope and names the field, writing nothing", async () => {
    const shop = await createShop({ label: "r-strict" });
    const good = envelope(shop, { callId: "call_retell_strict" });
    const withoutArgs = { ...good };
    delete withoutArgs.args;

    const cases: Array<{ label: string; body: unknown; mentions: string }> = [
      { label: "no args", body: withoutArgs, mentions: "args" },
      {
        label: "args not an object",
        body: { ...good, args: "No cooling" },
        mentions: "args",
      },
      {
        label: "no call_id",
        body: envelope(shop, { call: { call_id: undefined } }),
        mentions: "call.call_id",
      },
      {
        label: "empty call_id",
        body: envelope(shop, { call: { call_id: "  " } }),
        mentions: "call.call_id",
      },
      {
        label: "call_id over 128 characters",
        body: envelope(shop, { call: { call_id: "x".repeat(129) } }),
        mentions: "call.call_id",
      },
      {
        label: "no address line 1",
        body: envelope(shop, {
          args: {
            address: { city: "Austin", countryCode: "US" },
          },
        }),
        mentions: "args.address.line1",
      },
      {
        label: "no city",
        body: envelope(shop, {
          args: {
            address: { line1: "12 Elm St", countryCode: "US" },
          },
        }),
        mentions: "args.address.city",
      },
      {
        label: "no country code",
        body: envelope(shop, {
          args: {
            address: { line1: "12 Elm St", city: "Austin" },
          },
        }),
        mentions: "args.address.countryCode",
      },
      {
        label: "country code of the wrong shape",
        body: envelope(shop, {
          args: {
            address: {
              line1: "12 Elm St",
              city: "Austin",
              countryCode: "USA",
            },
          },
        }),
        mentions: "args.address.countryCode",
      },
      {
        label: "no caller last name",
        body: envelope(shop, { args: { caller: { firstName: "Maria" } } }),
        mentions: "args.caller.lastName",
      },
      {
        label: "unknown key inside an address",
        body: envelope(shop, {
          args: {
            address: {
              line1: "12 Elm St",
              city: "Austin",
              countryCode: "US",
              gateCode: "1234",
            },
          },
        }),
        mentions: "gateCode",
      },
      {
        label: "invalid caller email",
        body: envelope(shop, {
          args: {
            caller: {
              firstName: "Maria",
              lastName: "Lopez",
              email: "not-an-email",
            },
          },
        }),
        mentions: "args.caller.email",
      },
      {
        label: "preferred window that ends before it starts",
        body: envelope(shop, {
          args: {
            preferredWindow: {
              startsAt: "2030-01-02T10:00:00Z",
              endsAt: "2030-01-02T09:00:00Z",
            },
          },
        }),
        mentions: "args.preferredWindow",
      },
    ];
    for (const attempt of cases) {
      const response = await post(shop.key, attempt.body);
      expect(response.status, attempt.label).toBe(422);
      expect(response.body.error.message, attempt.label).toContain(
        attempt.mentions,
      );
    }

    // A body that is not an object at all is a 422 too, never a 500.
    for (const body of [[], "text"]) {
      const response = await post(shop.key, body);
      expect(response.status).toBe(422);
    }
    expect(await counts(shop.companyId)).toEqual(NOTHING);
  });

  it("tolerates what the platform and the model may add: extra fields, no name, nulls for optional fields", async () => {
    const shop = await createShop({ label: "r-tolerant" });

    const extras = envelope(shop, {
      callId: "call_retell_extras",
      call: { future_platform_field: { nested: true }, recording_url: "x" },
      top: { execution_message: "hello", something_new: 1 },
    });
    const noName = envelope(shop, { callId: "call_retell_noname" });
    delete noName.name;
    const nulls = envelope(shop, {
      callId: "call_retell_nulls",
      args: {
        caller: { firstName: "Maria", lastName: "Lopez", email: null },
        address: {
          line1: "12 Elm St",
          line2: null,
          city: "Austin",
          region: null,
          postalCode: "78701",
          countryCode: "us",
        },
        unit: null,
        preferredWindow: null,
      },
    });

    for (const body of [extras, noName, nulls]) {
      const response = await post(shop.key, body);
      expect(response.status).toBe(201);
    }
    // Same caller and address on three calls: one customer, one address.
    const after = await counts(shop.companyId);
    expect(after).toMatchObject({ customers: 1, addresses: 1, requests: 3 });
    const address = await prisma.serviceAddress.findFirstOrThrow({
      where: { companyId: shop.companyId },
    });
    expect(address.countryCode).toBe("US");
  });

  it("leaves the fixed 3.1 contract alone: POST /agent/requests still refuses a Retell envelope", async () => {
    const shop = await createShop({ label: "r-contract" });
    const response = await request(app)
      .post("/api/v1/agent/requests")
      .set("Authorization", `Bearer ${shop.key}`)
      .send(envelope(shop) as object);
    expect(response.status).toBe(422);
    expect(await counts(shop.companyId)).toEqual(NOTHING);
  });
});

describe("retell adapter: idempotency on the platform's call id", () => {
  it("replays a retry, refuses a reused call id with different content, and replays across both routes", async () => {
    const shop = await createShop({ label: "r-replay" });
    const body = envelope(shop, { callId: "call_retell_replay" });

    const first = await post(shop.key, body);
    expect(first.status).toBe(201);

    // The same call again: the platform's own fields differ (transcript grew,
    // status changed) and the model wrote the args in another key order. Still
    // the same call, the same answer.
    const args = body.args as Body;
    const again = await post(shop.key, {
      call: {
        ...(body.call as Body),
        transcript: `${TRANSCRIPT} ... and more`,
        call_status: "ended",
      },
      args: {
        issue: args.issue,
        address: args.address,
        caller: args.caller,
      },
      name: "create_service_request",
    });
    expect(again.status).toBe(200);
    expect(again.body.data).toEqual({ ...first.body.data, replayed: true });
    const after = await counts(shop.companyId);
    expect(after).toMatchObject({
      customers: 1,
      requests: 1,
      actions: 1,
      events: 1,
    });

    // A reused call id with different content, or a different caller number.
    for (const changed of [
      envelope(shop, {
        callId: "call_retell_replay",
        args: {
          issue: {
            summary: "No cooling",
            description: "Something else entirely",
            category: "AC repair",
          },
        },
      }),
      envelope(shop, { callId: "call_retell_replay", from: "+15559998888" }),
    ]) {
      const reused = await post(shop.key, changed);
      expect(reused.status).toBe(422);
      expect(reused.body.error.code).toBe("AGENT_CALL_ID_REUSED");
    }
    expect(await counts(shop.companyId)).toEqual(after);

    // The 3.1 route, given the identical content and the same call id, is the
    // same call: one service, one audit row.
    const viaContract = await request(app)
      .post("/api/v1/agent/requests")
      .set("Authorization", `Bearer ${shop.key}`)
      .send({
        dialledNumber: shop.number,
        callId: "call_retell_replay",
        caller: { ...(args.caller as Body), phone: "+15551234567" },
        address: args.address,
        issue: args.issue,
      });
    expect(viaContract.status).toBe(200);
    expect(viaContract.body.data).toEqual({
      ...first.body.data,
      replayed: true,
    });
    expect(await counts(shop.companyId)).toEqual(after);
  });

  it("turns 8 parallel posts of one call into exactly one request", async () => {
    const shop = await createShop({ label: "r-parallel" });
    const body = envelope(shop, { callId: "call_retell_parallel" });
    const responses = await Promise.all(
      Array.from({ length: 8 }, () => post(shop.key, body)),
    );
    for (const response of responses) {
      expect([200, 201]).toContain(response.status);
    }
    expect(
      responses.filter((response) => response.body.data.replayed === false),
    ).toHaveLength(1);
    expect(new Set(responses.map((r) => r.body.data.requestId)).size).toBe(1);
    expect(await counts(shop.companyId)).toMatchObject({
      customers: 1,
      requests: 1,
      actions: 1,
    });
  });
});

describe("retell adapter: limits and company state", () => {
  it("caps a company at 100 agent requests per 24 hours, but still replays at the cap", async () => {
    const shop = await createShop({ label: "r-cap" });
    const first = await post(
      shop.key,
      envelope(shop, { callId: "call_retell_cap_first" }),
    );
    expect(first.status).toBe(201);
    const action = await prisma.agentAction.findFirstOrThrow({
      where: { companyId: shop.companyId },
    });
    await prisma.agentAction.createMany({
      data: Array.from({ length: 99 }, (_, index) => ({
        companyId: shop.companyId,
        credentialId: shop.credentialId,
        action: "CREATE_REQUEST",
        callId: `seed-${index}`,
        customerId: action.customerId,
        requestId: action.requestId,
        bodyFingerprint: "seed",
        result: {},
      })),
    });

    const blocked = await post(
      shop.key,
      envelope(shop, { callId: "call_retell_cap_new" }),
    );
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("AGENT_DAILY_LIMIT");
    expect(
      await prisma.serviceRequest.count({
        where: { companyId: shop.companyId },
      }),
    ).toBe(1);

    const replay = await post(
      shop.key,
      envelope(shop, { callId: "call_retell_cap_first" }),
    );
    expect(replay.status).toBe(200);
    expect(replay.body.data.replayed).toBe(true);
  });

  it("refuses writes for a cancelled company and writes nothing", async () => {
    const shop = await createShop({ label: "r-cancelled", cancelled: true });
    const response = await post(shop.key, envelope(shop));
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe("COMPANY_CANCELLED");
    expect(await counts(shop.companyId)).toEqual(NOTHING);
  });

  it("shares ONE 20-writes-a-minute allowance per credential with POST /agent/requests", async () => {
    const shop = await createShop({ label: "r-limit" });
    for (let call = 1; call <= 10; call += 1) {
      const response = await post(
        shop.key,
        envelope(shop, { callId: `call_retell_limit_${call}` }),
      );
      expect(response.status).toBe(201);
    }
    for (let call = 1; call <= 10; call += 1) {
      const response = await request(app)
        .post("/api/v1/agent/requests")
        .set("Authorization", `Bearer ${shop.key}`)
        .send({
          dialledNumber: shop.number,
          caller: {
            firstName: "Maria",
            lastName: "Lopez",
            phone: "+15551234567",
          },
          address: {
            line1: "12 Elm St",
            city: "Austin",
            postalCode: "78701",
            countryCode: "US",
          },
          issue: {
            summary: "No cooling",
            description: "The AC blows warm air since this morning",
            category: "AC repair",
          },
        });
      expect(response.status).toBe(201);
    }
    const limited = await post(
      shop.key,
      envelope(shop, { callId: "call_retell_limit_over" }),
    );
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("RATE_LIMITED");
    expect(
      await prisma.serviceRequest.count({
        where: { companyId: shop.companyId },
      }),
    ).toBe(20);
  });
});
