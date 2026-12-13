/**
 * Task 1.11b — Xero client (`AccountingProviderClient`).
 *
 * Xero is never contacted and the database is never touched: every test
 * injects a mock `fetchImpl`, a scripted token + tenant source and a base URL.
 * The database-backed token source (`getValidXeroAccessToken`) is covered by
 * accounting-xero-connection.test.ts.
 *
 * Request assertions read the RAW body text where exactness matters, because
 * the contract is that amounts are written as number literals, not floats.
 */
import { describe, expect, it } from "vitest";
import type { AccountingConnection } from "../src/generated/prisma/index.js";
import type {
  AccountingInvoiceDto,
  AccountingPaymentDto,
} from "../src/modules/accounting/accounting-provider.port.js";
import { AccountingProviderRegistry } from "../src/modules/accounting/accounting-provider.registry.js";
import { registerAccountingProviders } from "../src/modules/accounting/accounting.bootstrap.js";
import { AccountingInvalidInputError } from "../src/modules/accounting/accounting.money.js";
import { AccountingReconnectRequiredError } from "../src/modules/accounting/qbo.service.js";
import {
  XERO_API_BASE_URL,
  XeroApiFaultError,
  XeroTotalMismatchError,
  createXeroClient,
  registerXeroProvider,
  xeroWhereLiteral,
  type XeroClientDeps,
} from "../src/modules/accounting/xero.client.js";
import { XeroTransientError } from "../src/modules/accounting/xero.oauth.js";

// ------------------------------------------------------------------ harness

const BASE = "https://xero.test/api.xro/2.0";
const TENANT = "11111111-2222-4333-8444-555555555555";
const TOKEN = "tok-secret-123";
const CONTACT_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

interface Recorded {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: string | undefined;
  json: Record<string, unknown> | undefined;
}

type Reply = () => Response;
interface Route {
  match: (call: Recorded) => boolean;
  reply: Reply;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function validationFault(...messages: string[]): Response {
  return json(400, {
    ErrorNumber: 10,
    Type: "ValidationException",
    Message: "A validation exception occurred",
    Elements: [{ ValidationErrors: messages.map((Message) => ({ Message })) }],
  });
}

const DUPLICATE_NAME =
  "The contact name Dana Reyes is already assigned to another contact. The contact name must be unique across all active contacts.";

const isGet = (path: string, where?: string) => (call: Recorded) =>
  call.method === "GET" &&
  call.url.pathname === `/api.xro/2.0${path}` &&
  (where === undefined || call.url.searchParams.get("where") === where);
const isWrite = (method: "POST" | "PUT", path: string) => (call: Recorded) =>
  call.method === method && call.url.pathname === `/api.xro/2.0${path}`;

const route = (match: Route["match"], reply: Reply): Route => ({
  match,
  reply,
});

/** A scripted sequence for one matcher: first reply, then second, ... */
function sequence(match: Route["match"], replies: Reply[]): Route {
  let index = 0;
  return {
    match,
    reply: () => (replies[Math.min(index++, replies.length - 1)] as Reply)(),
  };
}

function harness(routes: Route[], extra: XeroClientDeps = {}) {
  const calls: Recorded[] = [];
  const unmatched: Recorded[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = typeof init?.body === "string" ? init.body : undefined;
    const call: Recorded = {
      method: init?.method ?? "GET",
      url,
      headers: Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>),
      ),
      body,
      json: body ? (JSON.parse(body) as Record<string, unknown>) : undefined,
    };
    calls.push(call);
    const found = routes.find((candidate) => candidate.match(call));
    if (!found) {
      unmatched.push(call);
      return json(500, { unmatched: true });
    }
    return found.reply();
  }) as typeof fetch;

  const connection = {
    id: "00000000-0000-4000-8000-000000000001",
    companyId: "00000000-0000-4000-8000-000000000002",
    provider: "XERO",
    status: "CONNECTED",
    externalCompanyId: TENANT,
  } as unknown as AccountingConnection;

  const client = createXeroClient(connection, {
    fetchImpl,
    apiBaseUrl: BASE,
    getAccessGrant: async () => ({ accessToken: TOKEN, tenantId: TENANT }),
    ...extra,
  });
  return { client, calls, unmatched, connection };
}

const INVOICE: AccountingInvoiceDto = {
  customerExternalId: CONTACT_ID,
  invoiceNumber: "INV-1001",
  issueDate: "2026-03-09",
  dueDate: "2026-03-23",
  currency: "USD",
  totalMinor: "5000",
  discountMinor: "0",
  taxMinor: "0",
  lines: [{ description: "Capacitor", amountMinor: "5000" }],
};

const PAYMENT: AccountingPaymentDto = {
  invoiceExternalId: "inv-1",
  customerExternalId: CONTACT_ID,
  amountMinor: "5000",
  currency: "USD",
  date: "2026-03-10",
};

const REVENUE_WHERE = 'Type=="REVENUE"';
const BANK_WHERE = 'Type=="BANK"';

/** Out of order on purpose: the lowest ACTIVE code (200) must win. */
const revenueAccounts = route(isGet("/Accounts", REVENUE_WHERE), () =>
  json(200, {
    Accounts: [
      { AccountID: "a2", Code: "260", Type: "REVENUE", Status: "ACTIVE" },
      { AccountID: "a0", Code: "190", Type: "REVENUE", Status: "ARCHIVED" },
      { AccountID: "a1", Code: "200", Type: "REVENUE", Status: "ACTIVE" },
      { AccountID: "a3", Type: "REVENUE", Status: "ACTIVE" },
    ],
  }),
);
const bankAccounts = route(isGet("/Accounts", BANK_WHERE), () =>
  json(200, {
    Accounts: [
      {
        AccountID: "b2",
        Code: "091",
        Type: "BANK",
        Status: "ACTIVE",
        CurrencyCode: "EUR",
      },
      {
        AccountID: "b1",
        Code: "090",
        Type: "BANK",
        Status: "ACTIVE",
        CurrencyCode: "USD",
      },
    ],
  }),
);
const noInvoiceYet = route(isGet("/Invoices"), () =>
  json(200, { Invoices: [] }),
);
const invoiceCreated = (total: number, id = "inv-1") =>
  route(isWrite("POST", "/Invoices"), () =>
    json(200, {
      Invoices: [
        {
          InvoiceID: id,
          UpdatedDateUTC: "/Date(1760000000000+0000)/",
          Total: total,
        },
      ],
    }),
  );
const paymentCreated = route(isWrite("PUT", "/Payments"), () =>
  json(200, {
    Payments: [
      { PaymentID: "pay-1", UpdatedDateUTC: "/Date(1760000000001+0000)/" },
    ],
  }),
);

function bodyOf(call: Recorded | undefined): Record<string, unknown> {
  return (call?.json ?? {}) as Record<string, unknown>;
}
function lineItems(call: Recorded | undefined): Record<string, unknown>[] {
  return bodyOf(call).LineItems as Record<string, unknown>[];
}

// -------------------------------------------------------------- where literal

describe("xeroWhereLiteral", () => {
  it("quotes plain values", () => {
    expect(xeroWhereLiteral("dana@example.test")).toBe('"dana@example.test"');
    expect(xeroWhereLiteral("INV-0001")).toBe('"INV-0001"');
  });

  it.each(['a"b', "a\\b", "a\nb", "a\tb", "a\u0000b", '" || true || "'])(
    "refuses %j (no documented escape exists)",
    (bad) => {
      expect(xeroWhereLiteral(bad)).toBeNull();
    },
  );
});

// ------------------------------------------------------------------ transport

describe("transport", () => {
  it("builds the URL and sends bearer, tenant and accept headers", async () => {
    const h = harness([
      route(isGet("/Contacts"), () => json(200, { Contacts: [] })),
    ]);
    await h.client.findCustomerByEmail("dana@example.test");
    const call = h.calls[0] as Recorded;
    expect(call.url.origin + call.url.pathname).toBe(`${BASE}/Contacts`);
    expect(call.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(call.headers["Xero-tenant-id"]).toBe(TENANT);
    expect(call.headers.Accept).toBe("application/json");
    expect(call.headers["Content-Type"]).toBeUndefined();
  });

  it("sends the JSON content type and tenant header on writes", async () => {
    const h = harness([
      route(isWrite("POST", "/Contacts"), () =>
        json(200, { Contacts: [{ ContactID: CONTACT_ID }] }),
      ),
    ]);
    await h.client.createCustomer({ name: "Dana Reyes" });
    const call = h.calls[0] as Recorded;
    expect(call.headers["Content-Type"]).toBe("application/json");
    expect(call.headers["Xero-tenant-id"]).toBe(TENANT);
  });

  it("defaults to the real Xero base URL", () => {
    expect(XERO_API_BASE_URL).toBe("https://api.xero.com/api.xro/2.0");
  });

  it("re-reads the token and tenant before EVERY call (rotation lesson)", async () => {
    let n = 0;
    const h = harness(
      [
        route(isGet("/Contacts"), () => json(200, { Contacts: [] })),
        route(isGet("/Invoices"), () => json(200, { Invoices: [] })),
      ],
      {
        getAccessGrant: async () => {
          n += 1;
          return { accessToken: `tok-${n}`, tenantId: `tenant-${n}` };
        },
      },
    );
    await h.client.findCustomerByEmail("a@example.test");
    await h.client.findCustomerByEmail("b@example.test");
    expect(n).toBe(2);
    expect(h.calls[0]?.headers.Authorization).toBe("Bearer tok-1");
    expect(h.calls[0]?.headers["Xero-tenant-id"]).toBe("tenant-1");
    expect(h.calls[1]?.headers.Authorization).toBe("Bearer tok-2");
    expect(h.calls[1]?.headers["Xero-tenant-id"]).toBe("tenant-2");
  });

  it("refuses a connection that is not a Xero one", () => {
    expect(() =>
      createXeroClient({
        id: "x",
        companyId: "y",
        provider: "QUICKBOOKS_ONLINE",
      } as unknown as AccountingConnection),
    ).toThrow("requires a Xero connection");
  });
});

// ------------------------------------------------------------------- contacts

describe("findCustomerByEmail", () => {
  it("queries by EmailAddress and returns the ref with UpdatedDateUTC as version", async () => {
    const h = harness([
      route(isGet("/Contacts"), () =>
        json(200, {
          Contacts: [
            {
              ContactID: CONTACT_ID,
              EmailAddress: "Dana@Example.test",
              UpdatedDateUTC: "/Date(1760000000000+0000)/",
            },
          ],
        }),
      ),
    ]);
    const ref = await h.client.findCustomerByEmail("  dana@example.test ");
    expect(ref).toEqual({
      externalId: CONTACT_ID,
      externalVersion: "/Date(1760000000000+0000)/",
    });
    expect(h.calls[0]?.url.searchParams.get("where")).toBe(
      'EmailAddress=="dana@example.test"',
    );
  });

  it("returns null when nothing matches, and ignores archived or different emails", async () => {
    const h = harness([
      route(isGet("/Contacts"), () =>
        json(200, {
          Contacts: [
            { ContactID: "c1", EmailAddress: "other@example.test" },
            {
              ContactID: "c2",
              EmailAddress: "dana@example.test",
              ContactStatus: "ARCHIVED",
            },
          ],
        }),
      ),
    ]);
    expect(await h.client.findCustomerByEmail("dana@example.test")).toBeNull();
  });

  it("picks one deterministically when several contacts share the email", async () => {
    const h = harness([
      route(isGet("/Contacts"), () =>
        json(200, {
          Contacts: [
            { ContactID: "ccc", EmailAddress: "d@example.test" },
            { ContactID: "aaa", EmailAddress: "d@example.test" },
          ],
        }),
      ),
    ]);
    expect(
      (await h.client.findCustomerByEmail("d@example.test"))?.externalId,
    ).toBe("aaa");
  });

  it("does not send an email it cannot quote safely (no network call)", async () => {
    const h = harness([]);
    expect(await h.client.findCustomerByEmail('x" || Name!="')).toBeNull();
    expect(h.calls).toHaveLength(0);
  });

  it("treats a body without the Contacts array as a bad response", async () => {
    const h = harness([route(isGet("/Contacts"), () => json(200, {}))]);
    await expect(
      h.client.findCustomerByEmail("dana@example.test"),
    ).rejects.toMatchObject({ reason: "bad_response" });
  });
});

describe("createCustomer / updateCustomer", () => {
  const created = route(isWrite("POST", "/Contacts"), () =>
    json(200, {
      Contacts: [
        { ContactID: CONTACT_ID, UpdatedDateUTC: "/Date(1760000000000+0000)/" },
      ],
    }),
  );

  it("creates with Name, EmailAddress and Phones", async () => {
    const h = harness([created]);
    const ref = await h.client.createCustomer({
      name: "Dana Reyes",
      email: "dana@example.test",
      phone: " 555-0100 ",
    });
    expect(ref).toEqual({
      externalId: CONTACT_ID,
      externalVersion: "/Date(1760000000000+0000)/",
    });
    expect(h.calls[0]?.json).toEqual({
      Name: "Dana Reyes",
      EmailAddress: "dana@example.test",
      Phones: [{ PhoneType: "DEFAULT", PhoneNumber: "555-0100" }],
    });
  });

  it("omits optional fields that are absent, and a phone Xero would reject", async () => {
    const h = harness([created]);
    await h.client.createCustomer({ name: "Dana", phone: "9".repeat(51) });
    expect(h.calls[0]?.json).toEqual({ Name: "Dana" });
  });

  it("returns a null version when Xero sends no UpdatedDateUTC", async () => {
    const h = harness([
      route(isWrite("POST", "/Contacts"), () =>
        json(200, { Contacts: [{ ContactID: CONTACT_ID }] }),
      ),
    ]);
    expect(
      (await h.client.createCustomer({ name: "Dana" })).externalVersion,
    ).toBeNull();
  });

  it("updates by ContactID through POST /Contacts", async () => {
    const h = harness([created]);
    const ref = await h.client.updateCustomer(
      { externalId: CONTACT_ID, externalVersion: "old" },
      { name: "Dana Reyes", email: "dana@example.test" },
    );
    expect(ref.externalId).toBe(CONTACT_ID);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.json).toEqual({
      ContactID: CONTACT_ID,
      Name: "Dana Reyes",
      EmailAddress: "dana@example.test",
    });
  });

  it("retries a duplicate-name refusal ONCE with ' (Aera)' on create", async () => {
    const h = harness([
      sequence(isWrite("POST", "/Contacts"), [
        () => validationFault(DUPLICATE_NAME),
        () => json(200, { Contacts: [{ ContactID: CONTACT_ID }] }),
      ]),
    ]);
    await h.client.createCustomer({ name: "Dana Reyes" });
    expect(h.calls.map((c) => c.json?.Name)).toEqual([
      "Dana Reyes",
      "Dana Reyes (Aera)",
    ]);
  });

  it("applies the same retry on update", async () => {
    const h = harness([
      sequence(isWrite("POST", "/Contacts"), [
        () => validationFault(DUPLICATE_NAME),
        () => json(200, { Contacts: [{ ContactID: CONTACT_ID }] }),
      ]),
    ]);
    await h.client.updateCustomer(
      { externalId: CONTACT_ID, externalVersion: null },
      { name: "Dana Reyes" },
    );
    expect(h.calls.map((c) => c.json?.Name)).toEqual([
      "Dana Reyes",
      "Dana Reyes (Aera)",
    ]);
    expect(h.calls[1]?.json?.ContactID).toBe(CONTACT_ID);
  });

  it("surfaces the fault when the suffixed name collides too", async () => {
    const h = harness([
      route(isWrite("POST", "/Contacts"), () =>
        validationFault(DUPLICATE_NAME),
      ),
    ]);
    await expect(
      h.client.createCustomer({ name: "Dana Reyes" }),
    ).rejects.toBeInstanceOf(XeroApiFaultError);
    expect(h.calls).toHaveLength(2);
  });

  it("does not retry other refusals", async () => {
    const h = harness([
      route(isWrite("POST", "/Contacts"), () =>
        validationFault("Email address must be valid."),
      ),
    ]);
    await expect(
      h.client.createCustomer({ name: "Dana", email: "nope" }),
    ).rejects.toThrow("Email address must be valid.");
    expect(h.calls).toHaveLength(1);
  });

  it("keeps the suffixed name within Xero's 255-character limit", async () => {
    const h = harness([
      sequence(isWrite("POST", "/Contacts"), [
        () => validationFault(DUPLICATE_NAME),
        () => json(200, { Contacts: [{ ContactID: CONTACT_ID }] }),
      ]),
    ]);
    await h.client.createCustomer({ name: "N".repeat(400) });
    expect((h.calls[0]?.json?.Name as string).length).toBe(255);
    const second = h.calls[1]?.json?.Name as string;
    expect(second.length).toBe(255);
    expect(second.endsWith(" (Aera)")).toBe(true);
  });
});

// ------------------------------------------------------------------- invoices

describe("createInvoice", () => {
  it("dedupes first, looks the revenue account up when fresh, then creates", async () => {
    const h = harness([noInvoiceYet, revenueAccounts, invoiceCreated(50)]);
    const ref = await h.client.createInvoice(INVOICE);

    expect(ref).toEqual({
      externalId: "inv-1",
      externalVersion: "/Date(1760000000000+0000)/",
    });
    expect(h.unmatched).toHaveLength(0);
    expect(
      h.calls.map((c) => `${c.method} ${c.url.pathname.split("/").pop()}`),
    ).toEqual(["GET Invoices", "GET Accounts", "POST Invoices"]);
    expect(h.calls[0]?.url.searchParams.get("where")).toBe(
      'InvoiceNumber=="INV-1001"',
    );

    const post = h.calls[2] as Recorded;
    expect(post.json).toMatchObject({
      Type: "ACCREC",
      Status: "AUTHORISED",
      Contact: { ContactID: CONTACT_ID },
      Date: "2026-03-09",
      DueDate: "2026-03-23",
      InvoiceNumber: "INV-1001",
      CurrencyCode: "USD",
      LineAmountTypes: "Exclusive",
    });
    expect(post.json).not.toHaveProperty("InvoiceID");
    expect(lineItems(post)).toEqual([
      {
        Description: "Capacitor",
        Quantity: 1,
        UnitAmount: 50,
        AccountCode: "200",
        TaxType: "NONE",
      },
    ]);
    // The amount reaches the wire as the exact literal, not a re-printed float.
    expect(post.body).toContain('"UnitAmount":50.00');
  });

  it("omits DueDate when the DTO has none", async () => {
    const h = harness([noInvoiceYet, revenueAccounts, invoiceCreated(50)]);
    await h.client.createInvoice({ ...INVOICE, dueDate: undefined });
    expect(h.calls[2]?.json).not.toHaveProperty("DueDate");
  });

  it("uses the cached revenue account on later invoices (one lookup per client)", async () => {
    const h = harness([noInvoiceYet, revenueAccounts, invoiceCreated(50)]);
    await h.client.createInvoice(INVOICE);
    await h.client.createInvoice({ ...INVOICE, invoiceNumber: "INV-1002" });
    const accountLookups = h.calls.filter(isGet("/Accounts"));
    expect(accountLookups).toHaveLength(1);
    expect(h.calls.filter(isWrite("POST", "/Invoices"))).toHaveLength(2);
    expect(lineItems(h.calls.at(-1))[0]?.AccountCode).toBe("200");
  });

  it("does not cache a failed account lookup", async () => {
    const h = harness([
      noInvoiceYet,
      sequence(isGet("/Accounts", REVENUE_WHERE), [
        () => json(500, {}),
        () =>
          json(200, {
            Accounts: [{ Code: "200", Type: "REVENUE", Status: "ACTIVE" }],
          }),
      ]),
      invoiceCreated(50),
    ]);
    await expect(h.client.createInvoice(INVOICE)).rejects.toBeInstanceOf(
      XeroTransientError,
    );
    await expect(h.client.createInvoice(INVOICE)).resolves.toBeDefined();
    expect(h.calls.filter(isGet("/Accounts"))).toHaveLength(2);
  });

  it("fails clearly, before writing, when Xero has no active revenue account", async () => {
    const h = harness([
      noInvoiceYet,
      route(isGet("/Accounts", REVENUE_WHERE), () =>
        json(200, {
          Accounts: [{ Code: "200", Type: "REVENUE", Status: "ARCHIVED" }],
        }),
      ),
    ]);
    await expect(h.client.createInvoice(INVOICE)).rejects.toThrow(
      /no active revenue account/,
    );
    expect(h.calls.filter(isWrite("POST", "/Invoices"))).toHaveLength(0);
  });

  it("represents a discount as one negative line on the same account", async () => {
    const h = harness([noInvoiceYet, revenueAccounts, invoiceCreated(65)]);
    await h.client.createInvoice({
      ...INVOICE,
      lines: [
        { description: "Capacitor", amountMinor: "5000" },
        { description: "Labour", amountMinor: "2500" },
      ],
      discountMinor: "1000",
      totalMinor: "6500",
    });
    const post = h.calls[2] as Recorded;
    expect(lineItems(post)).toHaveLength(3);
    expect(lineItems(post)[2]).toEqual({
      Description: "Discount",
      Quantity: 1,
      UnitAmount: -10,
      AccountCode: "200",
      TaxType: "NONE",
    });
    expect(post.body).toContain('"UnitAmount":-10.00');
  });

  it("carries tax as one 'Tax' line so the total matches Aera exactly", async () => {
    const h = harness([noInvoiceYet, revenueAccounts, invoiceCreated(53.6)]);
    await h.client.createInvoice({
      ...INVOICE,
      taxMinor: "360",
      totalMinor: "5360",
    });
    const post = h.calls[2] as Recorded;
    expect(lineItems(post)).toHaveLength(2);
    expect(lineItems(post)[1]).toEqual({
      Description: "Tax",
      Quantity: 1,
      UnitAmount: 3.6,
      AccountCode: "200",
      TaxType: "NONE",
    });
    expect(post.body).toContain('"UnitAmount":3.60');
    // Every line, including Tax, is TaxType NONE: Xero computes no tax of its own.
    expect(lineItems(post).every((l) => l.TaxType === "NONE")).toBe(true);
  });

  it("orders lines, then Discount, then Tax when both apply", async () => {
    const h = harness([noInvoiceYet, revenueAccounts, invoiceCreated(71)]);
    await h.client.createInvoice({
      ...INVOICE,
      lines: [
        { description: "Capacitor", amountMinor: "5000" },
        { description: "Labour", amountMinor: "2500" },
      ],
      discountMinor: "1000",
      taxMinor: "600",
      totalMinor: "7100",
    });
    expect(lineItems(h.calls[2]).map((l) => l.Description)).toEqual([
      "Capacitor",
      "Labour",
      "Discount",
      "Tax",
    ]);
  });

  it("adds no Discount or Tax line when both are zero", async () => {
    const h = harness([noInvoiceYet, revenueAccounts, invoiceCreated(50)]);
    await h.client.createInvoice(INVOICE);
    expect(lineItems(h.calls[2])).toHaveLength(1);
  });

  it("adopts an existing ACCREC invoice for the SAME contact instead of duplicating", async () => {
    const h = harness([
      route(isGet("/Invoices"), () =>
        json(200, {
          Invoices: [
            {
              InvoiceID: "existing-1",
              Type: "ACCREC",
              Contact: { ContactID: CONTACT_ID.toUpperCase() },
            },
          ],
        }),
      ),
      revenueAccounts,
      invoiceCreated(50, "existing-1"),
    ]);
    const ref = await h.client.createInvoice(INVOICE);
    expect(ref.externalId).toBe("existing-1");
    const writes = h.calls.filter(isWrite("POST", "/Invoices"));
    expect(writes).toHaveLength(1);
    expect(writes[0]?.json?.InvoiceID).toBe("existing-1");
  });

  it("ignores same-numbered invoices of another contact or another type", async () => {
    const h = harness([
      route(isGet("/Invoices"), () =>
        json(200, {
          Invoices: [
            {
              InvoiceID: "theirs",
              Type: "ACCREC",
              Contact: { ContactID: "ffffffff-0000-4000-8000-000000000000" },
            },
            {
              InvoiceID: "a-bill",
              Type: "ACCPAY",
              Contact: { ContactID: CONTACT_ID },
            },
          ],
        }),
      ),
      revenueAccounts,
      invoiceCreated(50, "new-1"),
    ]);
    const ref = await h.client.createInvoice(INVOICE);
    expect(ref.externalId).toBe("new-1");
    expect(h.calls.at(-1)?.json).not.toHaveProperty("InvoiceID");
  });

  it("skips the dedupe query (never sends a malformed filter) for an unquotable number", async () => {
    const h = harness([revenueAccounts, invoiceCreated(50)]);
    await h.client.createInvoice({ ...INVOICE, invoiceNumber: 'INV-"1"' });
    expect(h.calls.filter(isGet("/Invoices"))).toHaveLength(0);
    expect(h.calls.at(-1)?.json?.InvoiceNumber).toBe('INV-"1"');
  });

  it("throws a typed mismatch error when Xero records a different total", async () => {
    const h = harness([noInvoiceYet, revenueAccounts, invoiceCreated(49.99)]);
    const error = (await h.client
      .createInvoice(INVOICE)
      .catch((e: unknown) => e)) as XeroTotalMismatchError;
    expect(error).toBeInstanceOf(XeroTotalMismatchError);
    expect(error.code).toBe("ACCOUNTING_TOTAL_MISMATCH");
    expect(error.message).toContain("49.99");
    expect(error.message).toContain("50.00");
    expect(error.message).toContain("INV-1001");
  });

  it("treats a response without a numeric Total as a bad response", async () => {
    const h = harness([
      noInvoiceYet,
      revenueAccounts,
      route(isWrite("POST", "/Invoices"), () =>
        json(200, { Invoices: [{ InvoiceID: "inv-1" }] }),
      ),
    ]);
    await expect(h.client.createInvoice(INVOICE)).rejects.toMatchObject({
      reason: "bad_response",
    });
  });

  it("skips the total comparison above 2^53 (the echoed number is a rounded float)", async () => {
    const h = harness([noInvoiceYet, revenueAccounts, invoiceCreated(1)]);
    await expect(
      h.client.createInvoice({
        ...INVOICE,
        totalMinor: "9007199254740993",
        lines: [{ description: "Big", amountMinor: "9007199254740993" }],
      }),
    ).resolves.toBeDefined();
    expect(h.calls.at(-1)?.body).toContain('"UnitAmount":90071992547409.93');
  });

  it("writes a zero-decimal currency without a fraction", async () => {
    const h = harness([noInvoiceYet, revenueAccounts, invoiceCreated(5000)]);
    await h.client.createInvoice({
      ...INVOICE,
      currency: "JPY",
      totalMinor: "5000",
      lines: [{ description: "Capacitor", amountMinor: "5000" }],
    });
    expect(h.calls.at(-1)?.body).toContain('"UnitAmount":5000,');
    expect(h.calls.at(-1)?.json?.CurrencyCode).toBe("JPY");
  });

  describe("validates before any network call", () => {
    it("rejects lines - discount + tax that do not equal the total", async () => {
      const h = harness([]);
      await expect(
        h.client.createInvoice({ ...INVOICE, totalMinor: "5001" }),
      ).rejects.toBeInstanceOf(AccountingInvalidInputError);
      expect(h.calls).toHaveLength(0);
    });

    it("rejects an invoice with no lines", async () => {
      const h = harness([]);
      await expect(
        h.client.createInvoice({ ...INVOICE, lines: [], totalMinor: "0" }),
      ).rejects.toThrow(/no line items/);
      expect(h.calls).toHaveLength(0);
    });

    it("rejects malformed amounts and unknown currencies", async () => {
      const h = harness([]);
      await expect(
        h.client.createInvoice({ ...INVOICE, discountMinor: "-1" }),
      ).rejects.toBeInstanceOf(AccountingInvalidInputError);
      await expect(
        h.client.createInvoice({ ...INVOICE, currency: "NOPE" }),
      ).rejects.toBeInstanceOf(AccountingInvalidInputError);
      expect(h.calls).toHaveLength(0);
    });
  });
});

describe("updateInvoice", () => {
  it("updates by InvoiceID with the full body and no dedupe query", async () => {
    const h = harness([revenueAccounts, invoiceCreated(50)]);
    const ref = await h.client.updateInvoice(
      { externalId: "inv-1", externalVersion: "old" },
      INVOICE,
    );
    expect(ref.externalId).toBe("inv-1");
    expect(h.calls.filter(isGet("/Invoices"))).toHaveLength(0);
    const post = h.calls.at(-1) as Recorded;
    expect(post.json).toMatchObject({
      InvoiceID: "inv-1",
      Type: "ACCREC",
      Status: "AUTHORISED",
      InvoiceNumber: "INV-1001",
    });
  });

  it("verifies the total on update too", async () => {
    const h = harness([revenueAccounts, invoiceCreated(12)]);
    await expect(
      h.client.updateInvoice(
        { externalId: "inv-1", externalVersion: null },
        INVOICE,
      ),
    ).rejects.toBeInstanceOf(XeroTotalMismatchError);
  });

  it("validates before any network call", async () => {
    const h = harness([]);
    await expect(
      h.client.updateInvoice(
        { externalId: "inv-1", externalVersion: null },
        { ...INVOICE, taxMinor: "1" },
      ),
    ).rejects.toBeInstanceOf(AccountingInvalidInputError);
    expect(h.calls).toHaveLength(0);
  });
});

// ------------------------------------------------------------------- payments

describe("createPayment", () => {
  it("looks the bank account up when fresh, then PUTs the payment", async () => {
    const h = harness([bankAccounts, paymentCreated]);
    const ref = await h.client.createPayment(PAYMENT);

    expect(ref).toEqual({
      externalId: "pay-1",
      externalVersion: "/Date(1760000000001+0000)/",
    });
    expect(h.calls.map((c) => c.method)).toEqual(["GET", "PUT"]);
    expect(h.calls[0]?.url.searchParams.get("where")).toBe(BANK_WHERE);
    const put = h.calls[1] as Recorded;
    expect(put.json).toEqual({
      Invoice: { InvoiceID: "inv-1" },
      Account: { Code: "090" },
      Date: "2026-03-10",
      Amount: 50,
    });
    expect(put.body).toContain('"Amount":50.00');
    expect(put.headers["Xero-tenant-id"]).toBe(TENANT);
  });

  it("uses the cached bank list on later payments (one lookup per client)", async () => {
    const h = harness([bankAccounts, paymentCreated]);
    await h.client.createPayment(PAYMENT);
    await h.client.createPayment({ ...PAYMENT, amountMinor: "125" });
    expect(h.calls.filter(isGet("/Accounts"))).toHaveLength(1);
    expect(h.calls.at(-1)?.body).toContain('"Amount":1.25');
  });

  it("picks the bank account whose currency matches the payment", async () => {
    const h = harness([bankAccounts, paymentCreated]);
    await h.client.createPayment({ ...PAYMENT, currency: "EUR" });
    expect(h.calls.at(-1)?.json?.Account).toEqual({ Code: "091" });
  });

  it("fails clearly, before writing, when no bank account has that currency", async () => {
    const h = harness([bankAccounts, paymentCreated]);
    await expect(
      h.client.createPayment({ ...PAYMENT, currency: "GBP" }),
    ).rejects.toThrow(/no active bank account in GBP/);
    expect(h.calls.filter(isWrite("PUT", "/Payments"))).toHaveLength(0);
  });

  it("fails clearly when Xero has no bank account at all", async () => {
    const h = harness([
      route(isGet("/Accounts", BANK_WHERE), () => json(200, { Accounts: [] })),
      paymentCreated,
    ]);
    await expect(h.client.createPayment(PAYMENT)).rejects.toThrow(
      /no active bank account to record payments/,
    );
    expect(h.calls.filter(isWrite("PUT", "/Payments"))).toHaveLength(0);
  });

  it("accepts a bank account that reports no currency", async () => {
    const h = harness([
      route(isGet("/Accounts", BANK_WHERE), () =>
        json(200, {
          Accounts: [{ Code: "090", Type: "BANK", Status: "ACTIVE" }],
        }),
      ),
      paymentCreated,
    ]);
    await h.client.createPayment(PAYMENT);
    expect(h.calls.at(-1)?.json?.Account).toEqual({ Code: "090" });
  });

  it("validates the amount before any network call", async () => {
    const h = harness([bankAccounts, paymentCreated]);
    await expect(
      h.client.createPayment({ ...PAYMENT, amountMinor: "-5" }),
    ).rejects.toBeInstanceOf(AccountingInvalidInputError);
    await expect(
      h.client.createPayment({ ...PAYMENT, currency: "NOPE" }),
    ).rejects.toBeInstanceOf(AccountingInvalidInputError);
    expect(h.calls).toHaveLength(0);
  });

  it("writes an amount above 2^53 exactly", async () => {
    const h = harness([bankAccounts, paymentCreated]);
    await h.client.createPayment({
      ...PAYMENT,
      amountMinor: "9007199254740993",
    });
    expect(h.calls.at(-1)?.body).toContain('"Amount":90071992547409.93');
  });
});

// --------------------------------------------------------------------- errors

describe("error handling", () => {
  const contactRoute = (reply: Reply) =>
    route(isWrite("POST", "/Contacts"), reply);

  it("parses ValidationException element messages (and never leaks the token)", async () => {
    const h = harness([
      contactRoute(() =>
        validationFault("Name is required", "Email address must be valid."),
      ),
    ]);
    const error = (await h.client
      .createCustomer({ name: "" })
      .catch((e: unknown) => e)) as XeroApiFaultError;
    expect(error).toBeInstanceOf(XeroApiFaultError);
    expect(error.code).toBe("ACCOUNTING_PROVIDER_REJECTED");
    expect(error.httpStatus).toBe(400);
    expect(error.faultMessages).toEqual([
      "Name is required",
      "Email address must be valid.",
    ]);
    expect(error.message).toContain(
      "Name is required; Email address must be valid.",
    );
    expect(error.message).not.toContain(TOKEN);
  });

  it("parses an ApiException body", async () => {
    const h = harness([
      contactRoute(() =>
        json(400, {
          ErrorNumber: 3,
          Type: "ApiException",
          Message: "The Contact could not be found",
        }),
      ),
    ]);
    await expect(h.client.createCustomer({ name: "Dana" })).rejects.toThrow(
      "The Contact could not be found",
    );
  });

  it("parses a problem-details body (Title/Detail)", async () => {
    const h = harness([
      contactRoute(() =>
        json(404, { Title: "Not Found", Detail: "Resource missing" }),
      ),
    ]);
    const error = (await h.client
      .createCustomer({ name: "Dana" })
      .catch((e: unknown) => e)) as XeroApiFaultError;
    expect(error.faultMessages).toEqual(["Resource missing"]);
    expect(error.httpStatus).toBe(404);
  });

  it("treats a 200 whose element still carries ValidationErrors as a refusal", async () => {
    const h = harness([
      contactRoute(() =>
        json(200, {
          Contacts: [
            {
              ContactID: "00000000-0000-0000-0000-000000000000",
              ValidationErrors: [{ Message: "Contact name is invalid" }],
            },
          ],
        }),
      ),
    ]);
    await expect(h.client.createCustomer({ name: "Dana" })).rejects.toThrow(
      "Contact name is invalid",
    );
  });

  it.each([401, 403])(
    "turns HTTP %i into a reconnect-required error without leaking the token",
    async (status) => {
      const h = harness([
        contactRoute(() =>
          json(status, {
            Title: "Unauthorized",
            Detail: `TokenExpired ${TOKEN}`,
          }),
        ),
      ]);
      const error = (await h.client
        .createCustomer({ name: "Dana" })
        .catch((e: unknown) => e)) as AccountingReconnectRequiredError;
      expect(error).toBeInstanceOf(AccountingReconnectRequiredError);
      expect(error.code).toBe("ACCOUNTING_RECONNECT_REQUIRED");
      expect(error.message).toContain("Xero");
      expect(error.message).not.toContain(TOKEN);
    },
  );

  it("turns 429 into a transient error and does NOT retry", async () => {
    const h = harness([
      contactRoute(
        () =>
          new Response("{}", { status: 429, headers: { "Retry-After": "30" } }),
      ),
    ]);
    const error = (await h.client
      .createCustomer({ name: "Dana" })
      .catch((e: unknown) => e)) as XeroTransientError;
    expect(error).toBeInstanceOf(XeroTransientError);
    expect(error.reason).toBe("rate_limited");
    expect(h.calls).toHaveLength(1);
  });

  it("turns 5xx, network failures and unreadable bodies into transient errors", async () => {
    const serverError = harness([contactRoute(() => json(503, {}))]);
    await expect(
      serverError.client.createCustomer({ name: "Dana" }),
    ).rejects.toMatchObject({ reason: "server_error" });

    const network = harness([
      contactRoute(() => {
        throw new TypeError("socket hang up");
      }),
    ]);
    await expect(
      network.client.createCustomer({ name: "Dana" }),
    ).rejects.toMatchObject({ reason: "network" });

    const html = harness([
      contactRoute(() => new Response("<html>gateway</html>", { status: 200 })),
    ]);
    await expect(
      html.client.createCustomer({ name: "Dana" }),
    ).rejects.toMatchObject({ reason: "bad_response" });
  });

  it("treats a failed status with no readable error as unexpected_status", async () => {
    const h = harness([contactRoute(() => json(400, {}))]);
    await expect(
      h.client.createCustomer({ name: "Dana" }),
    ).rejects.toMatchObject({
      reason: "unexpected_status",
    });
  });
});

// ------------------------------------------------------------------- wiring

describe("registration", () => {
  const xeroConnection = {
    id: "00000000-0000-4000-8000-000000000001",
    companyId: "00000000-0000-4000-8000-000000000002",
    provider: "XERO",
    externalCompanyId: TENANT,
  } as unknown as AccountingConnection;

  const METHODS = [
    "findCustomerByEmail",
    "createCustomer",
    "updateCustomer",
    "createInvoice",
    "updateInvoice",
    "createPayment",
  ] as const;

  it("registerXeroProvider makes a Xero connection resolvable to a client", async () => {
    const registry = new AccountingProviderRegistry();
    registerXeroProvider(registry);
    const client = await registry.resolve(xeroConnection);
    for (const method of METHODS)
      expect(typeof client[method]).toBe("function");
  });

  it("registerAccountingProviders now registers Xero beside QuickBooks, with no XERO_* configuration", async () => {
    const saved = {
      id: process.env.XERO_CLIENT_ID,
      secret: process.env.XERO_CLIENT_SECRET,
      redirect: process.env.XERO_REDIRECT_URI,
    };
    delete process.env.XERO_CLIENT_ID;
    delete process.env.XERO_CLIENT_SECRET;
    delete process.env.XERO_REDIRECT_URI;
    try {
      const registry = new AccountingProviderRegistry();
      registerAccountingProviders(registry);
      const client = await registry.resolve(xeroConnection);
      for (const method of METHODS)
        expect(typeof client[method]).toBe("function");
      expect(() => registerAccountingProviders(registry)).toThrow();
    } finally {
      for (const [key, value] of [
        ["XERO_CLIENT_ID", saved.id],
        ["XERO_CLIENT_SECRET", saved.secret],
        ["XERO_REDIRECT_URI", saved.redirect],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
