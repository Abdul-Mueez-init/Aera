/**
 * Task 1.10b — QuickBooks Online client (`AccountingProviderClient`).
 *
 * Intuit is never contacted and the database is never touched: every test
 * injects a mock `fetchImpl`, a fixed token source and a base URL. The
 * database-backed token source (`getValidQboAccessToken`) is covered by
 * accounting-qbo-connection.test.ts.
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
import { loadQboConfig } from "../src/modules/accounting/qbo.config.js";
import {
  QboApiFaultError,
  QboTotalMismatchError,
  createQboClient,
  escapeQboQueryLiteral,
  registerQboProvider,
  type QboClientDeps,
} from "../src/modules/accounting/qbo.client.js";
import {
  AccountingAmount,
  AccountingInvalidInputError,
  currencyExponent,
  minorToDecimalString,
  stringifyAmountBody,
} from "../src/modules/accounting/accounting.money.js";
import { QboTransientError } from "../src/modules/accounting/qbo.oauth.js";

// ------------------------------------------------------------------ harness

const BASE = "https://qbo.test";
const REALM = "9130350000000001";
const TOKEN = "tok-secret-123";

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

function fault(status: number, code: string, message: string, detail?: string) {
  return json(status, {
    Fault: {
      Error: [{ Message: message, Detail: detail ?? "", code }],
      type: "ValidationFault",
    },
    time: "2026-12-13T00:00:00.000-08:00",
  });
}

function queryText(call: Recorded): string {
  return call.url.searchParams.get("query") ?? "";
}

const isQuery = (needle: string) => (call: Recorded) =>
  call.method === "GET" &&
  call.url.pathname.endsWith("/query") &&
  queryText(call).includes(needle);
const isPost = (endpoint: string) => (call: Recorded) =>
  call.method === "POST" && call.url.pathname.endsWith(`/${endpoint}`);
const isGet = (path: string) => (call: Recorded) =>
  call.method === "GET" && call.url.pathname.endsWith(path);

/** Routes are matched in order; each reply is built fresh per request. */
function harness(routes: Route[], extra: QboClientDeps = {}) {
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
    const route = routes.find((candidate) => candidate.match(call));
    if (!route) {
      unmatched.push(call);
      return json(500, { unmatched: true });
    }
    return route.reply();
  }) as typeof fetch;

  const connection = {
    id: "00000000-0000-4000-8000-000000000001",
    companyId: "00000000-0000-4000-8000-000000000002",
    provider: "QUICKBOOKS_ONLINE",
    status: "CONNECTED",
    externalCompanyId: REALM,
  } as unknown as AccountingConnection;

  const client = createQboClient(connection, {
    fetchImpl,
    apiBaseUrl: BASE,
    getAccessToken: async () => TOKEN,
    ...extra,
  });
  return { client, calls, unmatched, connection };
}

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

const INVOICE: AccountingInvoiceDto = {
  customerExternalId: "58",
  invoiceNumber: "INV-1001",
  issueDate: "2026-03-09",
  dueDate: "2026-03-23",
  currency: "USD",
  totalMinor: "5000",
  discountMinor: "0",
  taxMinor: "0",
  lines: [{ description: "Capacitor", amountMinor: "5000" }],
};

const itemFound = route(isQuery("from Item"), () =>
  json(200, {
    QueryResponse: {
      Item: [{ Id: "7", SyncToken: "0", Name: "Aera Services" }],
    },
  }),
);
const noInvoiceYet = route(isQuery("from Invoice"), () =>
  json(200, { QueryResponse: {} }),
);
const invoiceCreated = (totalAmt: number, id = "130") =>
  route(isPost("invoice"), () =>
    json(200, { Invoice: { Id: id, SyncToken: "0", TotalAmt: totalAmt } }),
  );

// --------------------------------------------------------------------- money

describe("minorToDecimalString", () => {
  it.each([
    ["0", 2, "0.00"],
    ["5", 2, "0.05"],
    ["99", 2, "0.99"],
    ["100", 2, "1.00"],
    ["12550", 2, "125.50"],
    ["007", 2, "0.07"],
    ["1234", 0, "1234"],
    ["1", 3, "0.001"],
    ["9007199254740993", 2, "90071992547409.93"],
    ["123456789012345678901234567890", 2, "1234567890123456789012345678.90"],
  ])("converts %s (exponent %i) to %s", (minor, exponent, expected) => {
    expect(minorToDecimalString(minor, exponent)).toBe(expected);
  });

  it.each(["", "-1", "1.5", "abc", "1e3", " 12", "12 "])(
    "rejects %j",
    (bad) => {
      expect(() => minorToDecimalString(bad, 2)).toThrow(
        AccountingInvalidInputError,
      );
    },
  );

  it("reads the minor-unit exponent from the currency", () => {
    expect(currencyExponent("USD")).toBe(2);
    expect(currencyExponent("JPY")).toBe(0);
    expect(currencyExponent("KWD")).toBe(3);
    expect(() => currencyExponent("NOPE")).toThrow(AccountingInvalidInputError);
  });
});

describe("stringifyAmountBody", () => {
  it("writes amounts as exact number literals, even above 2^53", () => {
    const body = stringifyAmountBody({
      Amount: AccountingAmount.fromMinor("9007199254740993", 2),
      Small: AccountingAmount.fromMinor("5", 2),
    });
    expect(body).toBe('{"Amount":90071992547409.93,"Small":0.05}');
  });

  it("writes a negated amount as a negative literal, never -0", () => {
    const body = stringifyAmountBody({
      Discount: AccountingAmount.fromMinor("500", 2, { negate: true }),
      Cents: AccountingAmount.fromMinor("5", 2, { negate: true }),
      Zero: AccountingAmount.fromMinor("0", 2, { negate: true }),
      Whole: AccountingAmount.fromMinor("1234", 0, { negate: true }),
      Huge: AccountingAmount.fromMinor("9007199254740993", 2, { negate: true }),
    });
    expect(body).toBe(
      '{"Discount":-5.00,"Cents":-0.05,"Zero":0.00,"Whole":-1234,"Huge":-90071992547409.93}',
    );
  });

  it("still refuses a negative SOURCE amount (negation is explicit only)", () => {
    expect(() => AccountingAmount.fromMinor("-500", 2)).toThrow(
      AccountingInvalidInputError,
    );
    expect(() =>
      AccountingAmount.fromMinor("-500", 2, { negate: true }),
    ).toThrow(AccountingInvalidInputError);
  });

  it("cannot be spoofed by text that looks like an amount marker", () => {
    const body = stringifyAmountBody({
      Description: 'say "hi" 12345678-1234-1234-1234-123456789012:99.99',
      Amount: AccountingAmount.fromMinor("100", 2),
    });
    const parsed = JSON.parse(body) as { Description: string; Amount: number };
    expect(parsed.Description).toContain(
      "12345678-1234-1234-1234-123456789012:99.99",
    );
    expect(parsed.Amount).toBe(1);
  });
});

describe("escapeQboQueryLiteral", () => {
  it("escapes quotes and backslashes", () => {
    expect(escapeQboQueryLiteral("o'brien")).toBe("o\\'brien");
    expect(escapeQboQueryLiteral("a\\b")).toBe("a\\\\b");
    expect(escapeQboQueryLiteral("x' OR Id != '")).toBe("x\\' OR Id != \\'");
  });
});

// ------------------------------------------------------------------ transport

describe("transport", () => {
  it("builds the URL, version and headers", async () => {
    const h = harness([
      route(isQuery("from Customer"), () => json(200, { QueryResponse: {} })),
    ]);
    await h.client.findCustomerByEmail("dana@example.test");
    const call = h.calls[0] as Recorded;
    expect(call.url.origin).toBe(BASE);
    expect(call.url.pathname).toBe(`/v3/company/${REALM}/query`);
    expect(call.url.searchParams.get("minorversion")).toBe("75");
    expect(call.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(call.headers.Accept).toBe("application/json");
  });

  it("sends JSON content type on POST only", async () => {
    const h = harness([
      route(isPost("customer"), () =>
        json(200, { Customer: { Id: "1", SyncToken: "0" } }),
      ),
    ]);
    await h.client.createCustomer({ name: "Dana Reyes" });
    expect((h.calls[0] as Recorded).headers["Content-Type"]).toBe(
      "application/json",
    );
  });

  it.each([
    ["sandbox", "sandbox-quickbooks.api.intuit.com"],
    ["production", "quickbooks.api.intuit.com"],
  ])("uses the %s API host from QBO_ENVIRONMENT", async (environment, host) => {
    const config = loadQboConfig({
      QBO_CLIENT_ID: "id",
      QBO_CLIENT_SECRET: "secret",
      QBO_REDIRECT_URI: "https://api.example.test/cb",
      QBO_ENVIRONMENT: environment,
    });
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL) => {
      calls.push(String(input));
      return json(200, { QueryResponse: {} });
    }) as typeof fetch;
    const client = createQboClient(
      {
        id: "c",
        companyId: "co",
        provider: "QUICKBOOKS_ONLINE",
        externalCompanyId: REALM,
      } as unknown as AccountingConnection,
      { config, fetchImpl, getAccessToken: async () => TOKEN },
    );
    await client.findCustomerByEmail("a@b.test");
    expect(new URL(calls[0] as string).host).toBe(host);
  });

  it("refuses a non-QuickBooks connection or one without a company ID", () => {
    const base = { id: "c", companyId: "co", externalCompanyId: REALM };
    expect(() =>
      createQboClient(
        { ...base, provider: "XERO" } as unknown as AccountingConnection,
        {
          apiBaseUrl: BASE,
        },
      ),
    ).toThrow();
    expect(() =>
      createQboClient(
        {
          ...base,
          provider: "QUICKBOOKS_ONLINE",
          externalCompanyId: null,
        } as unknown as AccountingConnection,
        { apiBaseUrl: BASE },
      ),
    ).toThrow(AccountingInvalidInputError);
  });
});

describe("error parsing", () => {
  const failing = (reply: Reply) =>
    harness([route(isPost("customer"), reply)]).client.createCustomer({
      name: "Dana",
    });

  it("turns a Fault body into a typed error with code and message", async () => {
    const error = await failing(() =>
      fault(400, "2050", "Invalid reference", "Customer not found"),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QboApiFaultError);
    const typed = error as QboApiFaultError;
    expect(typed.faultCode).toBe("2050");
    expect(typed.faultMessage).toBe("Invalid reference");
    expect(typed.message).toContain("2050");
    expect(typed.message).toContain("Invalid reference");
    expect(typed.message).not.toContain(TOKEN);
    expect(typed.message).not.toContain("Bearer");
  });

  it("reads the lower-case gateway/auth fault shape", async () => {
    const error = (await failing(() =>
      json(401, {
        fault: {
          error: [
            {
              message: "AuthenticationFailed",
              detail: "Token expired",
              code: "3200",
            },
          ],
          type: "AUTHENTICATION",
        },
      }),
    ).catch((e: unknown) => e)) as QboApiFaultError;
    expect(error).toBeInstanceOf(QboApiFaultError);
    expect(error.faultCode).toBe("3200");
    expect(error.httpStatus).toBe(401);
  });

  it.each([
    ["5xx", () => json(503, { anything: true }), "server_error"],
    ["429", () => json(429, {}), "rate_limited"],
    [
      "non-JSON 200",
      () => new Response("<html>oops</html>", { status: 200 }),
      "bad_response",
    ],
    [
      "non-JSON 4xx",
      () => new Response("Forbidden", { status: 403 }),
      "bad_response",
    ],
    [
      "non-fault 4xx JSON",
      () => json(404, { nothing: 1 }),
      "unexpected_status",
    ],
  ])("maps %s to a transient error", async (_label, reply, reason) => {
    const error = (await failing(reply as Reply).catch(
      (e: unknown) => e,
    )) as QboTransientError;
    expect(error).toBeInstanceOf(QboTransientError);
    expect(error.reason).toBe(reason);
  });

  it("maps a network failure to a transient error", async () => {
    const client = createQboClient(
      {
        id: "c",
        companyId: "co",
        provider: "QUICKBOOKS_ONLINE",
        externalCompanyId: REALM,
      } as unknown as AccountingConnection,
      {
        apiBaseUrl: BASE,
        getAccessToken: async () => TOKEN,
        fetchImpl: (async () => {
          throw new TypeError("fetch failed");
        }) as typeof fetch,
      },
    );
    const error = (await client
      .createCustomer({ name: "Dana" })
      .catch((e: unknown) => e)) as QboTransientError;
    expect(error).toBeInstanceOf(QboTransientError);
    expect(error.reason).toBe("network");
  });
});

// ------------------------------------------------------------------ customers

describe("customers", () => {
  it("finds by email with the quote escaped and URL-encoded", async () => {
    const h = harness([
      route(isQuery("from Customer"), () =>
        json(200, {
          QueryResponse: {
            Customer: [
              {
                Id: "60",
                SyncToken: "1",
                PrimaryEmailAddr: { Address: "O'Brien@x.test" },
              },
              {
                Id: "58",
                SyncToken: "2",
                PrimaryEmailAddr: { Address: "o'brien@x.test" },
              },
              {
                Id: "5",
                SyncToken: "0",
                PrimaryEmailAddr: { Address: "other@x.test" },
              },
            ],
          },
        }),
      ),
    ]);
    const found = await h.client.findCustomerByEmail("o'brien@x.test");
    expect(queryText(h.calls[0] as Recorded)).toBe(
      "select * from Customer where PrimaryEmailAddr = 'o\\'brien@x.test'",
    );
    // Lowest Id among exact (case-insensitive) matches; the loose row is ignored.
    expect(found).toEqual({ externalId: "58", externalVersion: "2" });
  });

  it("returns null when there is no match", async () => {
    const h = harness([
      route(isQuery("from Customer"), () => json(200, { QueryResponse: {} })),
    ]);
    expect(await h.client.findCustomerByEmail("none@x.test")).toBeNull();
  });

  it("creates with only the fields it has", async () => {
    const h = harness([
      route(isPost("customer"), () =>
        json(200, { Customer: { Id: "99", SyncToken: "0" } }),
      ),
    ]);
    const full = await h.client.createCustomer({
      name: "Dana Reyes",
      email: "dana@example.test",
      phone: "555-0100",
    });
    await h.client.createCustomer({ name: "No Contact" });
    expect(full).toEqual({ externalId: "99", externalVersion: "0" });
    expect((h.calls[0] as Recorded).json).toEqual({
      DisplayName: "Dana Reyes",
      PrimaryEmailAddr: { Address: "dana@example.test" },
      PrimaryPhone: { FreeFormNumber: "555-0100" },
    });
    expect((h.calls[1] as Recorded).json).toEqual({
      DisplayName: "No Contact",
    });
  });

  it("retries ONCE with the (Aera) suffix on a display-name collision (6240)", async () => {
    const h = harness([
      sequence(isPost("customer"), [
        () => fault(400, "6240", "Duplicate Name Exists Error"),
        () => json(200, { Customer: { Id: "77", SyncToken: "0" } }),
      ]),
    ]);
    const ref = await h.client.createCustomer({ name: "Jane Doe" });
    const posts = h.calls.filter((c) => c.method === "POST");
    expect(posts.map((c) => c.json?.DisplayName)).toEqual([
      "Jane Doe",
      "Jane Doe (Aera)",
    ]);
    expect(ref.externalId).toBe("77");
  });

  it("surfaces the fault when the suffixed name also collides", async () => {
    const h = harness([
      route(isPost("customer"), () =>
        fault(400, "6240", "Duplicate Name Exists Error"),
      ),
    ]);
    const error = await h.client
      .createCustomer({ name: "Jane Doe" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QboApiFaultError);
    expect(h.calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });

  it("does not retry other faults", async () => {
    const h = harness([
      route(isPost("customer"), () => fault(400, "2050", "Invalid reference")),
    ]);
    await h.client.createCustomer({ name: "Jane" }).catch(() => undefined);
    expect(h.calls).toHaveLength(1);
  });

  it("updates sparsely with Id and the stored SyncToken", async () => {
    const h = harness([
      route(isPost("customer"), () =>
        json(200, { Customer: { Id: "58", SyncToken: "3" } }),
      ),
    ]);
    const ref = await h.client.updateCustomer(
      { externalId: "58", externalVersion: "2" },
      { name: "Dana Reyes", email: "dana@example.test" },
    );
    expect((h.calls[0] as Recorded).json).toEqual({
      sparse: true,
      Id: "58",
      SyncToken: "2",
      DisplayName: "Dana Reyes",
      PrimaryEmailAddr: { Address: "dana@example.test" },
    });
    expect(ref).toEqual({ externalId: "58", externalVersion: "3" });
  });

  it("reads the current SyncToken first when none is stored", async () => {
    const h = harness([
      route(isGet("/customer/58"), () =>
        json(200, { Customer: { Id: "58", SyncToken: "9" } }),
      ),
      route(isPost("customer"), () =>
        json(200, { Customer: { Id: "58", SyncToken: "10" } }),
      ),
    ]);
    await h.client.updateCustomer(
      { externalId: "58", externalVersion: null },
      { name: "Dana Reyes" },
    );
    expect(h.calls.map((c) => c.method)).toEqual(["GET", "POST"]);
    expect((h.calls[1] as Recorded).json?.SyncToken).toBe("9");
  });

  it("re-reads the SyncToken and retries once on a stale object (5010)", async () => {
    const h = harness([
      route(isGet("/customer/58"), () =>
        json(200, { Customer: { Id: "58", SyncToken: "8" } }),
      ),
      sequence(isPost("customer"), [
        () => fault(400, "5010", "Stale Object Error"),
        () => json(200, { Customer: { Id: "58", SyncToken: "9" } }),
      ]),
    ]);
    const ref = await h.client.updateCustomer(
      { externalId: "58", externalVersion: "2" },
      { name: "Dana Reyes" },
    );
    const posts = h.calls.filter((c) => c.method === "POST");
    expect(posts.map((c) => c.json?.SyncToken)).toEqual(["2", "8"]);
    expect(ref.externalVersion).toBe("9");
  });

  it("applies the (Aera) suffix retry to updates as well", async () => {
    const h = harness([
      sequence(isPost("customer"), [
        () => fault(400, "6240", "Duplicate Name Exists Error"),
        () => json(200, { Customer: { Id: "58", SyncToken: "3" } }),
      ]),
    ]);
    await h.client.updateCustomer(
      { externalId: "58", externalVersion: "2" },
      { name: "Jane Doe" },
    );
    const names = h.calls.map((c) => c.json?.DisplayName);
    expect(names).toEqual(["Jane Doe", "Jane Doe (Aera)"]);
  });
});

// ------------------------------------------------------------------- invoices

describe("invoice create", () => {
  it("uses the existing item and writes the full invoice", async () => {
    const h = harness([noInvoiceYet, itemFound, invoiceCreated(50)]);
    const ref = await h.client.createInvoice(INVOICE);

    expect(ref).toEqual({ externalId: "130", externalVersion: "0" });
    // Order: DocNumber dedupe query first, then the item, then the write.
    expect(queryText(h.calls[0] as Recorded)).toBe(
      "select * from Invoice where DocNumber = 'INV-1001'",
    );
    const post = h.calls.find((c) => c.method === "POST") as Recorded;
    expect(post.json).toEqual({
      DocNumber: "INV-1001",
      TxnDate: "2026-03-09",
      DueDate: "2026-03-23",
      CustomerRef: { value: "58" },
      Line: [
        {
          DetailType: "SalesItemLineDetail",
          Amount: 50,
          Description: "Capacitor",
          SalesItemLineDetail: {
            ItemRef: { value: "7", name: "Aera Services" },
            Qty: 1,
            UnitPrice: 50,
            TaxCodeRef: { value: "NON" },
          },
        },
      ],
    });
    // No discount line, no tax detail when both are zero.
    expect(post.body).not.toContain("DiscountLineDetail");
    expect(post.body).not.toContain("TxnTaxDetail");
    expect(post.body).toContain('"Amount":50.00');
    expect(h.unmatched).toEqual([]);
  });

  it("creates the item on the first income account when it is missing, then caches it", async () => {
    const h = harness([
      noInvoiceYet,
      route(isQuery("from Item"), () => json(200, { QueryResponse: {} })),
      route(isQuery("from Account"), () =>
        json(200, {
          QueryResponse: {
            Account: [
              { Id: "80", SyncToken: "0" },
              { Id: "35", SyncToken: "0" },
            ],
          },
        }),
      ),
      route(isPost("item"), () =>
        json(200, { Item: { Id: "412", SyncToken: "0" } }),
      ),
      invoiceCreated(50),
    ]);
    await h.client.createInvoice(INVOICE);
    await h.client.createInvoice({ ...INVOICE, invoiceNumber: "INV-1002" });

    expect(
      queryText(
        h.calls.find((c) => queryText(c).includes("from Account")) as Recorded,
      ),
    ).toBe("select * from Account where AccountType = 'Income'");
    const itemPost = h.calls.find((c) =>
      c.url.pathname.endsWith("/item"),
    ) as Recorded;
    expect(itemPost.json).toEqual({
      Name: "Aera Services",
      Type: "Service",
      IncomeAccountRef: { value: "35" },
    });
    const invoicePosts = h.calls.filter((c) =>
      c.url.pathname.endsWith("/invoice"),
    );
    const lineOf = (c: Recorded) =>
      (
        c.json?.Line as {
          SalesItemLineDetail: { ItemRef: { value: string } };
        }[]
      )[0]?.SalesItemLineDetail.ItemRef.value;
    expect(invoicePosts.map(lineOf)).toEqual(["412", "412"]);
    // The item was looked up and created exactly once for the second invoice too.
    expect(
      h.calls.filter((c) => queryText(c).includes("from Item")),
    ).toHaveLength(1);
    expect(
      h.calls.filter((c) => c.url.pathname.endsWith("/item")),
    ).toHaveLength(1);
  });

  it("fails clearly when QuickBooks has no income account", async () => {
    const h = harness([
      noInvoiceYet,
      route(isQuery("from Item"), () => json(200, { QueryResponse: {} })),
      route(isQuery("from Account"), () => json(200, { QueryResponse: {} })),
    ]);
    await expect(h.client.createInvoice(INVOICE)).rejects.toBeInstanceOf(
      AccountingInvalidInputError,
    );
  });

  it("adds a discount line and carries tax as TotalTax", async () => {
    const h = harness([noInvoiceYet, itemFound, invoiceCreated(172.8)]);
    await h.client.createInvoice({
      ...INVOICE,
      totalMinor: "17280",
      discountMinor: "1000",
      taxMinor: "1280",
      lines: [
        { description: "Capacitor", amountMinor: "5000" },
        { description: "Labor", amountMinor: "12000" },
      ],
    });
    const post = h.calls.find((c) => c.method === "POST") as Recorded;
    const lines = post.json?.Line as Record<string, unknown>[];
    expect(lines).toHaveLength(3);
    expect(lines[2]).toEqual({
      DetailType: "DiscountLineDetail",
      Amount: 10,
      DiscountLineDetail: { PercentBased: false, TaxCodeRef: { value: "NON" } },
    });
    expect(post.json?.TxnTaxDetail).toEqual({ TotalTax: 12.8 });
    expect(post.body).toContain('"TotalTax":12.80');
    expect(post.body).toContain('"Amount":10.00');
  });

  it("adopts an existing invoice with the same DocNumber and customer instead of duplicating", async () => {
    const h = harness([
      route(isQuery("from Invoice"), () =>
        json(200, {
          QueryResponse: {
            Invoice: [
              { Id: "130", SyncToken: "4", CustomerRef: { value: "58" } },
            ],
          },
        }),
      ),
      itemFound,
      route(isPost("invoice"), () =>
        json(200, { Invoice: { Id: "130", SyncToken: "5", TotalAmt: 50 } }),
      ),
    ]);
    const ref = await h.client.createInvoice(INVOICE);
    const posts = h.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.json).toMatchObject({
      sparse: true,
      Id: "130",
      SyncToken: "4",
    });
    expect(ref).toEqual({ externalId: "130", externalVersion: "5" });
  });

  it("does not adopt a same-numbered invoice that belongs to another customer", async () => {
    const h = harness([
      route(isQuery("from Invoice"), () =>
        json(200, {
          QueryResponse: {
            Invoice: [
              { Id: "999", SyncToken: "0", CustomerRef: { value: "OTHER" } },
            ],
          },
        }),
      ),
      itemFound,
      invoiceCreated(50, "131"),
    ]);
    const ref = await h.client.createInvoice(INVOICE);
    const post = h.calls.find((c) => c.method === "POST") as Recorded;
    expect(post.json).not.toHaveProperty("Id");
    expect(post.json).not.toHaveProperty("sparse");
    expect(ref.externalId).toBe("131");
  });

  it("escapes quotes in the DocNumber query", async () => {
    const h = harness([noInvoiceYet, itemFound, invoiceCreated(50)]);
    await h.client.createInvoice({ ...INVOICE, invoiceNumber: "A'1" });
    expect(queryText(h.calls[0] as Recorded)).toBe(
      "select * from Invoice where DocNumber = 'A\\'1'",
    );
  });

  it("throws QboTotalMismatchError when QuickBooks stores a different total", async () => {
    const h = harness([noInvoiceYet, itemFound, invoiceCreated(54)]);
    const error = await h.client
      .createInvoice(INVOICE)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QboTotalMismatchError);
    expect((error as Error).message).toContain("54.00");
    expect((error as Error).message).toContain("50.00");
  });

  it("rejects an inconsistent or empty invoice before sending anything", async () => {
    const h = harness([]);
    await expect(
      h.client.updateInvoice(
        { externalId: "130", externalVersion: "3" },
        { ...INVOICE, totalMinor: "5001" },
      ),
    ).rejects.toBeInstanceOf(AccountingInvalidInputError);
    await expect(
      h.client.createInvoice({ ...INVOICE, totalMinor: "5001" }),
    ).rejects.toBeInstanceOf(AccountingInvalidInputError);
    await expect(
      h.client.createInvoice({ ...INVOICE, lines: [], totalMinor: "0" }),
    ).rejects.toBeInstanceOf(AccountingInvalidInputError);
    // Validation is pure: nothing may have been sent, not even a lookup.
    expect(h.calls).toHaveLength(0);
  });

  it("keeps an amount above 2^53 exact on the wire", async () => {
    const h = harness([noInvoiceYet, itemFound, invoiceCreated(1)]);
    await h.client.createInvoice({
      ...INVOICE,
      totalMinor: "9007199254740993",
      lines: [{ description: "Big job", amountMinor: "9007199254740993" }],
    });
    const post = h.calls.find((c) => c.method === "POST") as Recorded;
    expect(post.body).toContain('"Amount":90071992547409.93');
    expect(post.body).toContain('"UnitPrice":90071992547409.93');
  });

  it("honours a zero-decimal currency", async () => {
    const h = harness([noInvoiceYet, itemFound, invoiceCreated(5000)]);
    await h.client.createInvoice({
      ...INVOICE,
      currency: "JPY",
      totalMinor: "5000",
      lines: [{ description: "Repair", amountMinor: "5000" }],
    });
    const post = h.calls.find((c) => c.method === "POST") as Recorded;
    expect(post.body).toContain('"Amount":5000,');
  });
});

describe("invoice update", () => {
  it("sends Id and the stored SyncToken, sparse, and re-sends lines", async () => {
    const h = harness([
      itemFound,
      route(isPost("invoice"), () =>
        json(200, { Invoice: { Id: "130", SyncToken: "4", TotalAmt: 50 } }),
      ),
    ]);
    const ref = await h.client.updateInvoice(
      { externalId: "130", externalVersion: "3" },
      INVOICE,
    );
    const post = h.calls.find((c) => c.method === "POST") as Recorded;
    expect(post.json).toMatchObject({
      sparse: true,
      Id: "130",
      SyncToken: "3",
      DocNumber: "INV-1001",
      CustomerRef: { value: "58" },
    });
    expect((post.json?.Line as unknown[]).length).toBe(1);
    // An update states the tax explicitly (even 0) so a removed tax is cleared.
    expect(post.body).toContain('"TotalTax":0.00');
    expect(ref).toEqual({ externalId: "130", externalVersion: "4" });
  });

  it("re-reads the SyncToken and retries once when a payment made it stale", async () => {
    const h = harness([
      itemFound,
      route(isGet("/invoice/130"), () =>
        json(200, { Invoice: { Id: "130", SyncToken: "7" } }),
      ),
      sequence(isPost("invoice"), [
        () => fault(400, "5010", "Stale Object Error"),
        () =>
          json(200, { Invoice: { Id: "130", SyncToken: "8", TotalAmt: 50 } }),
      ]),
    ]);
    const ref = await h.client.updateInvoice(
      { externalId: "130", externalVersion: "3" },
      INVOICE,
    );
    const posts = h.calls.filter((c) => c.method === "POST");
    expect(posts.map((c) => c.json?.SyncToken)).toEqual(["3", "7"]);
    expect(ref.externalVersion).toBe("8");
  });

  it("does not retry a second stale fault", async () => {
    const h = harness([
      itemFound,
      route(isGet("/invoice/130"), () =>
        json(200, { Invoice: { Id: "130", SyncToken: "7" } }),
      ),
      route(isPost("invoice"), () => fault(400, "5010", "Stale Object Error")),
    ]);
    await expect(
      h.client.updateInvoice(
        { externalId: "130", externalVersion: "3" },
        INVOICE,
      ),
    ).rejects.toBeInstanceOf(QboApiFaultError);
    expect(h.calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });
});

// ------------------------------------------------------------------- payments

describe("payments", () => {
  const PAYMENT: AccountingPaymentDto = {
    invoiceExternalId: "130",
    customerExternalId: "58",
    amountMinor: "7280",
    currency: "USD",
    date: "2026-03-10",
    method: "BANK_TRANSFER",
  };

  it("links the invoice and the customer", async () => {
    const h = harness([
      route(isPost("payment"), () =>
        json(200, { Payment: { Id: "201", SyncToken: "0" } }),
      ),
    ]);
    const ref = await h.client.createPayment(PAYMENT);
    const post = h.calls[0] as Recorded;
    expect(post.json).toEqual({
      CustomerRef: { value: "58" },
      TotalAmt: 72.8,
      TxnDate: "2026-03-10",
      Line: [
        {
          Amount: 72.8,
          LinkedTxn: [{ TxnId: "130", TxnType: "Invoice" }],
        },
      ],
    });
    expect(post.body).toContain('"TotalAmt":72.80');
    expect(ref).toEqual({ externalId: "201", externalVersion: "0" });
  });

  it("converts amounts by the currency's own precision", async () => {
    const h = harness([
      route(isPost("payment"), () =>
        json(200, { Payment: { Id: "202", SyncToken: "0" } }),
      ),
    ]);
    await h.client.createPayment({
      ...PAYMENT,
      currency: "JPY",
      amountMinor: "5000",
    });
    expect((h.calls[0] as Recorded).body).toContain('"TotalAmt":5000,');
  });
});

// -------------------------------------------------------------- registration

describe("registerQboProvider", () => {
  const connection = {
    id: "c",
    companyId: "co",
    provider: "QUICKBOOKS_ONLINE",
    externalCompanyId: REALM,
  } as unknown as AccountingConnection;

  it("registers a factory for QUICKBOOKS_ONLINE that yields a client", async () => {
    const registry = new AccountingProviderRegistry();
    registerQboProvider(registry, {
      apiBaseUrl: BASE,
      getAccessToken: async () => TOKEN,
    });
    const client = await registry.resolve(connection);
    for (const method of [
      "findCustomerByEmail",
      "createCustomer",
      "updateCustomer",
      "createInvoice",
      "updateInvoice",
      "createPayment",
    ] as const) {
      expect(typeof client[method]).toBe("function");
    }
  });

  it("refuses to register twice", () => {
    const registry = new AccountingProviderRegistry();
    registerQboProvider(registry, { apiBaseUrl: BASE });
    expect(() => registerQboProvider(registry, { apiBaseUrl: BASE })).toThrow();
  });
});
