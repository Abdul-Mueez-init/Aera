import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { prisma } from "../src/db/prisma.js";

const app = buildApp();
const PREVIEW = "/api/v1/customers/import/preview";
const COMMIT = "/api/v1/customers/import/commit";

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
    auth: { Authorization: `Bearer ${res.body.data.accessToken as string}` },
    companyId: res.body.data.company.id as string,
  };
}

const csv = (...lines: string[]) => lines.join("\n");
const HEADER = "First Name,Last Name,Email,Phone,Address,City";

function counts(companyId: string) {
  return Promise.all([
    prisma.customer.count({ where: { companyId } }),
    prisma.serviceAddress.count({ where: { companyId } }),
  ]).then(([customers, addresses]) => ({ customers, addresses }));
}

describe("customer import: access, validation and limits", () => {
  it("requires authentication", async () => {
    for (const path of [PREVIEW, COMMIT]) {
      const response = await request(app).post(path).send({ csv: "a" });
      expect(response.status).toBe(401);
    }
  });

  it("validates the body and the file", async () => {
    const { auth } = await registerOwner("validation");
    const missing = await request(app).post(PREVIEW).set(auth).send({});
    expect(missing.status).toBe(422);
    expect(missing.body.error.code).toBe("VALIDATION_FAILED");

    const tooLarge = await request(app)
      .post(PREVIEW)
      .set(auth)
      .send({ csv: "x".repeat(1_000_001) });
    expect(tooLarge.status).toBe(422);

    const noName = await request(app)
      .post(PREVIEW)
      .set(auth)
      .send({ csv: "Email\na@b.co" });
    expect(noName.status).toBe(422);
    expect(noName.body.error.code).toBe("IMPORT_NO_NAME_COLUMN");
  });

  it("rejects more than 1,000 rows on both endpoints and writes nothing", async () => {
    const { auth, companyId } = await registerOwner("rowcap");
    const rows = (n: number) =>
      csv(
        "Name,Email",
        ...Array.from({ length: n }, (_, i) => `Cap R${i},cap${i}@x.co`),
      );
    for (const path of [PREVIEW, COMMIT]) {
      const response = await request(app)
        .post(path)
        .set(auth)
        .send({ csv: rows(1001) });
      expect(response.status).toBe(422);
      expect(response.body.error.code).toBe("IMPORT_TOO_MANY_ROWS");
    }
    expect((await counts(companyId)).customers).toBe(0);

    const exact = await request(app)
      .post(COMMIT)
      .set(auth)
      .send({ csv: rows(1000) });
    expect(exact.status).toBe(200);
    expect(exact.body.data.summary.created).toBe(1000);
    expect((await counts(companyId)).customers).toBe(1000);
  });

  it("rate-limits imports per user", async () => {
    const { auth } = await registerOwner("ratelimit");
    const body = { csv: csv("Name,Email", "Rate Limit,rl@x.co") };
    for (let i = 0; i < 30; i += 1) {
      const ok = await request(app).post(PREVIEW).set(auth).send(body);
      expect(ok.status).toBe(200);
    }
    const blocked = await request(app).post(COMMIT).set(auth).send(body);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("RATE_LIMITED");
  });
});

describe("customer import: preview and commit", () => {
  it("preview reports every row and writes nothing", async () => {
    const { auth, companyId } = await registerOwner("preview");
    const response = await request(app)
      .post(PREVIEW)
      .set(auth)
      .send({
        csv: csv(
          HEADER,
          "Sarah,Khan,sarah@x.co,,12 Oak St,Austin",
          "Madonna,,m@x.co,,,",
          "Al,Roe,,,,",
        ),
      });
    expect(response.status).toBe(200);
    expect(response.body.data.summary).toEqual({
      total: 3,
      ok: 1,
      duplicate: 0,
      error: 2,
    });
    expect(response.body.data.rows[1].reason).toMatch(/first and a last name/);
    expect(response.body.data.rows[2].reason).toMatch(/email, phone, or address/);
    expect(await counts(companyId)).toEqual({ customers: 0, addresses: 0 });
  });

  it("commit creates each customer with its address and returns ids", async () => {
    const { auth, companyId } = await registerOwner("commit");
    const response = await request(app)
      .post(COMMIT)
      .set(auth)
      .send({
        csv: csv(
          HEADER,
          "Sarah,Khan,Sarah@X.co,,12 Oak St,Austin",
          "Bob,Lee,,555-111-2222,,",
        ),
      });
    expect(response.status).toBe(200);
    expect(response.body.data.summary).toMatchObject({ created: 2, error: 0 });
    expect(await counts(companyId)).toEqual({ customers: 2, addresses: 1 });

    const sarahId = response.body.data.rows[0].customerId as string;
    const detail = await request(app)
      .get(`/api/v1/customers/${sarahId}`)
      .set(auth);
    expect(detail.body.data.email).toBe("sarah@x.co");
    expect(detail.body.data.serviceAddresses).toHaveLength(1);
    expect(detail.body.data.serviceAddresses[0]).toMatchObject({
      line1: "12 Oak St",
      city: "Austin",
      countryCode: "US",
    });
  });

  it("a bad row never blocks the good rows", async () => {
    const { auth, companyId } = await registerOwner("isolation");
    const response = await request(app)
      .post(COMMIT)
      .set(auth)
      .send({
        csv: csv(
          HEADER,
          "Good,One,one@x.co,,,",
          "Bad,Email,not-an-email,,,",
          "Bad,Address,bad@x.co,,5 Elm St,",
          "Good,Two,two@x.co,,,",
        ),
      });
    expect(response.status).toBe(200);
    expect(
      response.body.data.rows.map((r: { status: string }) => r.status),
    ).toEqual(["created", "error", "error", "created"]);
    expect((await counts(companyId)).customers).toBe(2);
  });
});

describe("customer import: duplicates", () => {
  it("skips email (any case), phone, and name+address duplicates; never overwrites", async () => {
    const { auth, companyId } = await registerOwner("dupes");
    // Stored with mixed case on purpose: matching must be case-insensitive.
    const mixed = await prisma.customer.create({
      data: {
        companyId,
        firstName: "Mixed",
        lastName: "Case",
        email: "Mixed.Case@Example.com",
        notes: "original",
      },
    });
    const byPhone = await request(app)
      .post("/api/v1/customers")
      .set(auth)
      .send({ firstName: "Pat", lastName: "Phone", phone: "(555) 010-0199" });
    const byAddress = await request(app)
      .post("/api/v1/customers")
      .set(auth)
      .send({ firstName: "Ann", lastName: "Addr" });
    await request(app)
      .post(`/api/v1/customers/${byAddress.body.data.id}/addresses`)
      .set(auth)
      .send({ label: "Home", line1: "9 Pine Rd", city: "Dallas", countryCode: "US" });
    const archived = await request(app)
      .post("/api/v1/customers")
      .set(auth)
      .send({ firstName: "Old", lastName: "Gone", email: "gone@x.co" });
    await request(app)
      .delete(`/api/v1/customers/${archived.body.data.id}`)
      .set(auth);
    expect(byPhone.status).toBe(201);
    const before = await counts(companyId);

    const response = await request(app)
      .post(COMMIT)
      .set(auth)
      .send({
        csv: csv(
          HEADER,
          "Different,Name,MIXED.CASE@EXAMPLE.COM,,,",
          "Other,Person,,555.010.0199,,",
          "ann,addr,,,9 pine rd.,Dallas",
          // Has an email, so its phone is NOT checked: not a duplicate.
          "New,Person,new@x.co,5550100199,,",
          // Archived customers do not count as duplicates.
          "Back,Again,gone@x.co,,,",
        ),
      });
    expect(response.status).toBe(200);
    const statuses = response.body.data.rows.map(
      (r: { status: string }) => r.status,
    );
    expect(statuses).toEqual([
      "duplicate",
      "duplicate",
      "duplicate",
      "created",
      "created",
    ]);
    expect(response.body.data.rows[0].reason).toMatch(/email address/);
    expect(response.body.data.rows[1].reason).toMatch(/phone number/);
    expect(response.body.data.rows[2].reason).toMatch(/name and street address/);

    const after = await counts(companyId);
    expect(after.customers).toBe(before.customers + 2);
    const untouched = await prisma.customer.findUniqueOrThrow({
      where: { id: mixed.id },
    });
    expect(untouched).toMatchObject({
      firstName: "Mixed",
      lastName: "Case",
      notes: "original",
    });
  });

  it("treats a repeat inside the same file as a duplicate of the earlier row", async () => {
    const { auth, companyId } = await registerOwner("infile");
    const response = await request(app)
      .post(COMMIT)
      .set(auth)
      .send({
        csv: csv(
          HEADER,
          "First,Row,same@x.co,,,",
          "Second,Row,SAME@x.co,,,",
          "Third,Row,,555-777-8888,,",
          "Fourth,Row,,(555) 777 8888,,",
        ),
      });
    const rows = response.body.data.rows as Array<{
      status: string;
      reason?: string;
    }>;
    expect(rows.map((r) => r.status)).toEqual([
      "created",
      "duplicate",
      "created",
      "duplicate",
    ]);
    expect(rows[1]?.reason).toMatch(/row 2/);
    expect((await counts(companyId)).customers).toBe(2);
  });

  it("is replay-safe: committing the same file again creates nothing", async () => {
    const { auth, companyId } = await registerOwner("replay");
    const body = {
      csv: csv(
        HEADER,
        "Sarah,Khan,sarah@x.co,,12 Oak St,Austin",
        "Bob,Lee,,555-111-2222,,",
        "Cy,Park,,,4 Birch Ln,Plano",
      ),
    };
    const first = await request(app).post(COMMIT).set(auth).send(body);
    expect(first.body.data.summary.created).toBe(3);
    const second = await request(app).post(COMMIT).set(auth).send(body);
    expect(second.body.data.summary).toMatchObject({ created: 0, duplicate: 3 });
    expect(await counts(companyId)).toEqual({ customers: 3, addresses: 2 });
  });

  it("two overlapping commits of the same file create each customer once", async () => {
    const { auth, companyId } = await registerOwner("concurrent");
    const body = {
      csv: csv(
        HEADER,
        "Con,One,c1@x.co,,1 A St,Austin",
        "Con,Two,,555-333-4444,,",
        "Con,Three,,,3 C St,Austin",
      ),
    };
    const [a, b] = await Promise.all([
      request(app).post(COMMIT).set(auth).send(body),
      request(app).post(COMMIT).set(auth).send(body),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(
      a.body.data.summary.created + b.body.data.summary.created,
    ).toBe(3);
    expect((await counts(companyId)).customers).toBe(3);
  });
});

describe("customer import: tenant isolation", () => {
  it("never matches or writes another company's customers", async () => {
    const a = await registerOwner("tenant-a");
    const b = await registerOwner("tenant-b");
    await request(app)
      .post("/api/v1/customers")
      .set(b.auth)
      .send({ firstName: "Shared", lastName: "Email", email: "shared@x.co" });
    const bBefore = await counts(b.companyId);

    const body = {
      csv: csv("Name,Email", "Shared Email,shared@x.co"),
      // A client-supplied company id must be ignored.
      companyId: b.companyId,
    };
    const preview = await request(app).post(PREVIEW).set(a.auth).send(body);
    expect(preview.body.data.rows[0].status).toBe("ok");
    const commit = await request(app).post(COMMIT).set(a.auth).send(body);
    expect(commit.body.data.rows[0].status).toBe("created");

    expect((await counts(a.companyId)).customers).toBe(1);
    expect(await counts(b.companyId)).toEqual(bBefore);
  });
});

describe("customer import: atomicity", () => {
  it("rolls everything back if the address insert fails", async () => {
    const { auth, companyId } = await registerOwner("atomic");
    const realTransaction = prisma.$transaction.bind(prisma) as unknown as (
      fn: (tx: Record<string, unknown>) => Promise<unknown>,
      options?: unknown,
    ) => Promise<unknown>;
    const spy = vi.spyOn(prisma, "$transaction").mockImplementationOnce(((
      fn: (tx: Record<string, unknown>) => Promise<unknown>,
      options?: unknown,
    ) =>
      realTransaction(async (tx) => {
        const failing = new Proxy(tx, {
          get(target, property) {
            if (property === "serviceAddress") {
              return {
                createMany: () => {
                  throw new Error("simulated address failure");
                },
              };
            }
            const value = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        return fn(failing);
      }, options)) as never);

    try {
      const response = await request(app)
        .post(COMMIT)
        .set(auth)
        .send({
          csv: csv(
            HEADER,
            "Atomic,One,a1@x.co,,1 A St,Austin",
            "Atomic,Two,a2@x.co,,,",
          ),
        });
      expect(response.status).toBe(500);
      expect(await counts(companyId)).toEqual({ customers: 0, addresses: 0 });
    } finally {
      spy.mockRestore();
    }
  });
});
