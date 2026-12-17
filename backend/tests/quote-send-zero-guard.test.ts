/**
 * B4b — quote-send $0 guard.
 *
 * A quote carrying a $0 line must never reach a customer by accident:
 *  - mixed priced + $0 lines: ALWAYS 422 QUOTE_UNPRICED_ITEMS (allZero=false),
 *    even when the request carries allowZeroAmount: true;
 *  - all-$0 quote: 422 (allZero=true) unless allowZeroAmount: true is sent
 *    (the office's "courtesy quote" confirmation);
 *  - fully priced quote: sends exactly as before, with no body;
 *  - a refused send leaves the quote a DRAFT (no sentAt, no status change);
 *  - resend of a DECLINED quote goes through the same guard;
 *  - another company's quote is 404, never a guard answer.
 * Draft creation with $0 placeholder lines is unchanged.
 */
import request from "supertest";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { prisma } from "../src/db/prisma.js";

const app = buildApp();

type Auth = { Authorization: string };

async function registerOwner(label: string) {
  const suffix = `${label}-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
  const res = await request(app)
    .post("/api/v1/auth/register")
    .send({
      email: `owner-${suffix}@example.com`,
      password: "correct-horse-battery-staple",
      firstName: "Owner",
      lastName: label,
      companyName: `Company ${suffix}`,
    });
  expect(res.status).toBe(201);
  return {
    auth: { Authorization: `Bearer ${res.body.data.accessToken}` } as Auth,
  };
}

async function createJobFor(auth: Auth) {
  const customer = await request(app)
    .post("/api/v1/customers")
    .set(auth)
    .send({ firstName: "Sarah", lastName: "Connor" });
  expect(customer.status).toBe(201);
  const address = await request(app)
    .post(`/api/v1/customers/${customer.body.data.id}/addresses`)
    .set(auth)
    .send({
      label: "HQ",
      line1: "42 Resistance Way",
      city: "Los Angeles",
      countryCode: "US",
    });
  expect(address.status).toBe(201);
  const job = await request(app).post("/api/v1/jobs").set(auth).send({
    customerId: customer.body.data.id,
    serviceAddressId: address.body.data.id,
    serviceType: "Compressor Replacement",
    problemDescription: "Outdoor condenser fan not spinning",
  });
  expect(job.status).toBe(201);
  return {
    customerId: customer.body.data.id as string,
    jobId: job.body.data.id as string,
  };
}

type Line = { description: string; unitPriceMinor: number };

async function createDraftQuote(auth: Auth, lines: Line[]) {
  const { customerId, jobId } = await createJobFor(auth);
  const res = await request(app)
    .post("/api/v1/quotes")
    .set(auth)
    .send({
      customerId,
      jobId,
      currency: "USD",
      items: lines.map((line) => ({ ...line, quantity: "1" })),
    });
  // Draft creation with $0 placeholder lines must keep working.
  expect(res.status).toBe(201);
  expect(res.body.data.status).toBe("DRAFT");
  return res.body.data as {
    id: string;
    items: { id: string; description: string }[];
  };
}

function send(auth: Auth, quoteId: string, body?: Record<string, unknown>) {
  const req = request(app).post(`/api/v1/quotes/${quoteId}/send`).set(auth);
  return body === undefined ? req : req.send(body);
}

async function expectStillDraft(quoteId: string) {
  const row = await prisma.quote.findUniqueOrThrow({
    where: { id: quoteId },
    select: { status: true, sentAt: true },
  });
  expect(row.status).toBe("DRAFT");
  expect(row.sentAt).toBeNull();
}

const PRICED: Line = { description: "Run capacitor", unitPriceMinor: 8500 };
const ZERO_A: Line = {
  description: "Duct repair (price TBD)",
  unitPriceMinor: 0,
};
const ZERO_B: Line = {
  description: "Fan motor (price TBD)",
  unitPriceMinor: 0,
};

describe("quote send $0 guard (B4b)", () => {
  it("blocks a mixed priced + $0 quote with 422 and names only the $0 lines", async () => {
    const { auth } = await registerOwner("MixedBlocked");
    const quote = await createDraftQuote(auth, [PRICED, ZERO_A]);
    const zeroItem = quote.items.find(
      (i) => i.description === ZERO_A.description,
    )!;

    const res = await send(auth, quote.id);

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("QUOTE_UNPRICED_ITEMS");
    expect(res.body.data.allZero).toBe(false);
    expect(res.body.data.itemIds).toEqual([zeroItem.id]);
    expect(res.body.data.items).toEqual([
      { id: zeroItem.id, name: ZERO_A.description },
    ]);
    await expectStillDraft(quote.id);
  });

  it("still blocks a mixed quote when allowZeroAmount is true", async () => {
    const { auth } = await registerOwner("MixedFlag");
    const quote = await createDraftQuote(auth, [PRICED, ZERO_A]);

    const res = await send(auth, quote.id, { allowZeroAmount: true });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("QUOTE_UNPRICED_ITEMS");
    expect(res.body.data.allZero).toBe(false);
    await expectStillDraft(quote.id);
  });

  it("blocks an all-$0 quote without the flag and lists every line (allZero=true)", async () => {
    const { auth } = await registerOwner("AllZeroNoFlag");
    const quote = await createDraftQuote(auth, [ZERO_A, ZERO_B]);

    const res = await send(auth, quote.id);

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("QUOTE_UNPRICED_ITEMS");
    expect(res.body.data.allZero).toBe(true);
    expect(res.body.data.items.map((i: { name: string }) => i.name)).toEqual([
      ZERO_A.description,
      ZERO_B.description,
    ]);
    await expectStillDraft(quote.id);
  });

  it("sends an all-$0 quote when allowZeroAmount is true", async () => {
    const { auth } = await registerOwner("AllZeroFlag");
    const quote = await createDraftQuote(auth, [ZERO_A, ZERO_B]);

    const res = await send(auth, quote.id, { allowZeroAmount: true });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("SENT");
    expect(res.body.data.sentAt).toBeTruthy();
  });

  it("sends a fully priced quote with no body, exactly as before", async () => {
    const { auth } = await registerOwner("Priced");
    const quote = await createDraftQuote(auth, [
      PRICED,
      { description: "Labour", unitPriceMinor: 12000 },
    ]);

    const res = await send(auth, quote.id);

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("SENT");
  });

  it("guards the resend of a DECLINED quote too", async () => {
    const { auth } = await registerOwner("Resend");
    const quote = await createDraftQuote(auth, [ZERO_A]);
    expect((await send(auth, quote.id, { allowZeroAmount: true })).status).toBe(
      200,
    );
    const decline = await request(app)
      .post(`/api/v1/quotes/${quote.id}/respond`)
      .set(auth)
      .send({ action: "DECLINED" });
    expect(decline.status).toBe(200);
    expect(decline.body.data.status).toBe("DECLINED");

    const blocked = await send(auth, quote.id);
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.code).toBe("QUOTE_UNPRICED_ITEMS");
    expect(blocked.body.data.allZero).toBe(true);
    const stillDeclined = await prisma.quote.findUniqueOrThrow({
      where: { id: quote.id },
      select: { status: true },
    });
    expect(stillDeclined.status).toBe("DECLINED");

    const resent = await send(auth, quote.id, { allowZeroAmount: true });
    expect(resent.status).toBe(200);
    expect(resent.body.data.status).toBe("SENT");
  });

  it("rejects a non-boolean allowZeroAmount instead of ignoring it", async () => {
    const { auth } = await registerOwner("BadFlag");
    const quote = await createDraftQuote(auth, [ZERO_A]);

    const res = await send(auth, quote.id, { allowZeroAmount: "true" });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
    await expectStillDraft(quote.id);
  });

  it("returns 404 (not a guard answer) for another company's quote", async () => {
    const { auth: authA } = await registerOwner("OwnerA");
    const { auth: authB } = await registerOwner("OwnerB");
    const quote = await createDraftQuote(authA, [ZERO_A]);

    const res = await send(authB, quote.id, { allowZeroAmount: true });

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("RESOURCE_NOT_FOUND");
    await expectStillDraft(quote.id);
  });
});
