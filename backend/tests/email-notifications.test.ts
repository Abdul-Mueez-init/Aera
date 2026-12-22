import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import { resendEmailAdapter } from "../src/modules/notifications/resend-email.adapter.js";
import {
  buildNotificationEmail,
  buildPasswordResetEmail,
} from "../src/modules/notifications/email-templates.js";
import { prisma } from "../src/db/prisma.js";

const app = buildApp();

async function registerOwner(label: string) {
  const suffix = `${label}-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
  const payload = {
    email: `owner-${suffix}@example.com`,
    password: "correct-horse-battery-staple",
    firstName: "Owner",
    lastName: label,
    companyName: `Company ${suffix}`,
  };
  const res = await request(app).post("/api/v1/auth/register").send(payload);
  expect(res.status).toBe(201);
  return res.body.data as { accessToken: string };
}

async function createCustomerWithAddress(auth: { Authorization: string }) {
  const customer = await request(app)
    .post("/api/v1/customers")
    .set(auth)
    .send({ firstName: "Bilal", lastName: "Ahmed" });
  expect(customer.status).toBe(201);
  const address = await request(app)
    .post(`/api/v1/customers/${customer.body.data.id}/addresses`)
    .set(auth)
    .send({
      label: "Home",
      line1: "House 9, Block C",
      city: "Lahore",
      countryCode: "PK",
    });
  expect(address.status).toBe(201);
  return { customerId: customer.body.data.id as string };
}

describe("resendEmailAdapter", () => {
  const originalKey = env.RESEND_API_KEY;

  afterEach(() => {
    vi.unstubAllGlobals();
    (env as { RESEND_API_KEY?: string }).RESEND_API_KEY = originalKey;
  });

  it("skips sending (and never calls fetch) when RESEND_API_KEY is not configured", async () => {
    (env as { RESEND_API_KEY?: string }).RESEND_API_KEY = undefined;
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await expect(
      resendEmailAdapter.send({
        to: "a@example.com",
        subject: "Hi",
        html: "<p>Hi</p>",
        text: "Hi",
      }),
    ).resolves.toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("posts to the Resend API when a key is configured", async () => {
    (env as { RESEND_API_KEY?: string }).RESEND_API_KEY = "re_test_key";
    const fetchSpy = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, text: async () => "" });
    vi.stubGlobal("fetch", fetchSpy);

    await resendEmailAdapter.send({
      to: "a@example.com",
      subject: "Hi",
      html: "<p>Hi</p>",
      text: "Hi",
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("https://api.resend.com/emails");
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer re_test_key");
    expect(JSON.parse(init.body)).toMatchObject({
      to: ["a@example.com"],
      subject: "Hi",
    });
  });

  it("throws on a non-2xx response so the queue retries", async () => {
    (env as { RESEND_API_KEY?: string }).RESEND_API_KEY = "re_test_key";
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      text: async () => "invalid recipient",
    });
    vi.stubGlobal("fetch", fetchSpy);

    await expect(
      resendEmailAdapter.send({
        to: "bad",
        subject: "Hi",
        html: "<p>Hi</p>",
        text: "Hi",
      }),
    ).rejects.toThrow(/422/);
  });
});

describe("email HTML escaping", () => {
  const PAYLOAD = `<script>alert("x")</script>`;
  const ESCAPED = "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;";

  it("escapes a request title and customer name, leaving the text part as typed", async () => {
    const owner = await registerOwner("email-escape");
    const ownerAuth = { Authorization: `Bearer ${owner.accessToken}` };
    const customer = await request(app)
      .post("/api/v1/customers")
      .set(ownerAuth)
      .send({ firstName: "<img src=x>", lastName: "Ahmed" });
    expect(customer.status).toBe(201);
    const customerId = customer.body.data.id as string;
    const me = await request(app).get("/api/v1/auth/me").set(ownerAuth);
    const companyId = me.body.data.company.id as string;
    const address = await prisma.serviceAddress.create({
      data: {
        companyId,
        customerId,
        label: "Home",
        line1: "1 Main St",
        city: "Austin",
        countryCode: "US",
      },
    });
    const serviceRequest = await prisma.serviceRequest.create({
      data: {
        companyId,
        customerId,
        serviceAddressId: address.id,
        requestNumber: 1,
        title: PAYLOAD,
        description: "AC is warm",
        serviceCategory: "HVAC",
        source: "PHONE",
      },
    });

    const message = await buildNotificationEmail(
      {
        type: "REQUEST_STATUS_CHANGED",
        companyId,
        requestId: serviceRequest.id,
      },
      { email: "owner@example.com", firstName: "Owner" },
    );

    expect(message!.html).not.toContain("<script");
    expect(message!.html).not.toContain("<img");
    expect(message!.html).toContain(ESCAPED);
    expect(message!.html).toContain("&lt;img src=x&gt; Ahmed");
    expect(message!.text).toContain(PAYLOAD);
  });

  it("escapes the password reset greeting once and keeps the code highlighted", () => {
    const message = buildPasswordResetEmail({
      to: "a@example.com",
      firstName: "O'Brien <b>",
      code: "123456",
      ttlMinutes: 10,
    });
    expect(message.html).toContain("Hi O&#39;Brien &lt;b&gt;,");
    expect(message.html).not.toContain("&amp;lt;");
    expect(message.html).toMatch(/<strong [^>]*>123456<\/strong>/);
    expect(message.text).toContain("123456");
  });
});

describe("buildNotificationEmail", () => {
  it("returns null when the referenced record does not exist for the company", async () => {
    const message = await buildNotificationEmail(
      {
        type: "JOB_ASSIGNED",
        companyId: "00000000-0000-0000-0000-000000000000",
        jobId: "00000000-0000-0000-0000-000000000000",
      },
      { email: "tech@example.com", firstName: "Tina" },
    );
    expect(message).toBeNull();
  });

  it("builds a QUOTE_SENT email referencing the real quote total and customer", async () => {
    const owner = await registerOwner("email-tpl");
    const ownerAuth = { Authorization: `Bearer ${owner.accessToken}` };
    const { customerId } = await createCustomerWithAddress(ownerAuth);

    const me = await request(app).get("/api/v1/auth/me").set(ownerAuth);
    expect(me.status).toBe(200);
    const companyId = me.body.data.company.id as string;

    const quote = await request(app)
      .post("/api/v1/quotes")
      .set(ownerAuth)
      .send({
        customerId,
        currency: "USD",
        items: [
          {
            description: "Compressor replacement",
            quantity: "1",
            unitPriceMinor: 50000,
          },
        ],
      });
    expect(quote.status).toBe(201);

    const message = await buildNotificationEmail(
      { type: "QUOTE_SENT", companyId, quoteId: quote.body.data.id },
      { email: "owner@example.com", firstName: "Owner" },
    );

    expect(message).not.toBeNull();
    expect(message!.subject).toBe("Quote sent");
    expect(message!.html).toContain("500.00 USD");
    expect(message!.html).toContain("Bilal Ahmed");
  });

  it("returns null for a quote that belongs to a different company", async () => {
    const owner = await registerOwner("email-tpl-cross");
    const ownerAuth = { Authorization: `Bearer ${owner.accessToken}` };
    const { customerId } = await createCustomerWithAddress(ownerAuth);

    const quote = await request(app)
      .post("/api/v1/quotes")
      .set(ownerAuth)
      .send({
        customerId,
        currency: "USD",
        items: [
          {
            description: "Filter replacement",
            quantity: "1",
            unitPriceMinor: 2000,
          },
        ],
      });
    expect(quote.status).toBe(201);

    const message = await buildNotificationEmail(
      {
        type: "QUOTE_SENT",
        companyId: "00000000-0000-0000-0000-000000000000",
        quoteId: quote.body.data.id,
      },
      { email: "owner@example.com", firstName: "Owner" },
    );
    expect(message).toBeNull();
  });
});
