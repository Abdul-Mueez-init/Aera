import { describe, expect, it } from "vitest";
import {
  ImportFileError,
  MAX_IMPORT_ROWS,
  parseCsv,
  parseCustomerImport,
} from "../src/modules/customers/customer-import.parser.js";

function onlyRow(csv: string) {
  const parsed = parseCustomerImport(csv);
  expect(parsed.rows).toHaveLength(1);
  return parsed.rows[0]!;
}

describe("parseCsv", () => {
  it("handles quotes, embedded commas/newlines, CRLF and a BOM", () => {
    const rows = parseCsv(
      '\uFEFFName,Notes\r\n"Khan, Sarah","Line one\nLine ""two"""\r\nLee,x',
    );
    expect(rows).toEqual([
      ["Name", "Notes"],
      ["Khan, Sarah", 'Line one\nLine "two"'],
      ["Lee", "x"],
    ]);
  });

  it("detects a semicolon delimiter", () => {
    expect(parseCsv("Name;Phone\nSarah Khan;5551234567")).toEqual([
      ["Name", "Phone"],
      ["Sarah Khan", "5551234567"],
    ]);
  });

  it("rejects a quote that never closes", () => {
    expect(() => parseCsv('Name\n"oops')).toThrow(ImportFileError);
  });
});

describe("parseCustomerImport headers and names", () => {
  it("maps common header variants", () => {
    const row = onlyRow(
      "FirstName,Last Name,E-mail,Mobile,Street,Town,State,Postal Code\n" +
        "Sarah,Khan,Sarah@Example.com,(555) 123-4567,12 Oak St,Austin,TX,78701",
    );
    expect(row.ok).toBe(true);
    if (row.ok) {
      expect(row.value.email).toBe("sarah@example.com");
      expect(row.value.phone).toBe("(555) 123-4567");
      expect(row.value.keys.phoneDigits).toBe("5551234567");
      expect(row.value.address).toMatchObject({
        line1: "12 Oak St",
        city: "Austin",
        region: "TX",
        postalCode: "78701",
        countryCode: "US",
        label: "Service address",
      });
    }
  });

  it("splits a single name column, including 'Last, First'", () => {
    const a = onlyRow("Name,Email\nMary Jane Smith,a@b.co");
    const b = onlyRow("Customer,Email\n\"Khan, Sarah\",c@d.co");
    expect(a.ok && [a.value.firstName, a.value.lastName]).toEqual([
      "Mary Jane",
      "Smith",
    ]);
    expect(b.ok && [b.value.firstName, b.value.lastName]).toEqual([
      "Sarah",
      "Khan",
    ]);
  });

  it("reports unmapped columns and rejects a file with no name column", () => {
    expect(parseCustomerImport("Name,Email,Fax\nA B,a@b.co,1").ignoredColumns).toEqual(
      ["Fax"],
    );
    expect(() => parseCustomerImport("Email\na@b.co")).toThrow(
      /name column/,
    );
  });

  it("fails a one-word name without blocking the file", () => {
    const parsed = parseCustomerImport(
      "Name,Email\nMadonna,m@x.co\nJo Ng,j@x.co",
    );
    expect(parsed.rows.map((r) => r.ok)).toEqual([false, true]);
  });
});

describe("parseCustomerImport row rules", () => {
  it("rejects a row with no email, phone or address", () => {
    const row = onlyRow("Name\nAl Roe");
    expect(row.ok).toBe(false);
    if (!row.ok) {
      expect(row.reason).toMatch(/email, phone, or address/);
    }
  });

  it("requires street and city when any address field is present", () => {
    const row = onlyRow("Name,Address\nBob Lee,5 Elm St");
    expect(row.ok).toBe(false);
    if (!row.ok) {
      expect(row.reason).toMatch(/street and a city/);
    }
  });

  it("validates email, phone length, and country", () => {
    expect(onlyRow("Name,Email\nA B,not-an-email").ok).toBe(false);
    expect(onlyRow("Name,Phone\nA B,12345").ok).toBe(false);
    expect(
      onlyRow("Name,Address,City,Country\nA B,1 Elm,Austin,Narnia").ok,
    ).toBe(false);
    const ok = onlyRow("Name,Address,City,Country\nA B,1 Elm,Austin,Canada");
    expect(ok.ok && ok.value.address?.countryCode).toBe("CA");
  });

  it("skips blank lines but keeps spreadsheet row numbers", () => {
    const parsed = parseCustomerImport(
      "Name,Email\nA B,a@b.co\n,\n\nC D,c@d.co",
    );
    expect(parsed.rows.map((r) => r.rowNumber)).toEqual([2, 5]);
  });

  it("allows exactly the row cap and rejects one more", () => {
    const lines = (count: number) =>
      "Name,Email\n" +
      Array.from({ length: count }, (_, i) => `A B${i},a${i}@x.co`).join("\n");
    expect(parseCustomerImport(lines(MAX_IMPORT_ROWS)).rows).toHaveLength(
      MAX_IMPORT_ROWS,
    );
    expect(() => parseCustomerImport(lines(MAX_IMPORT_ROWS + 1))).toThrow(
      ImportFileError,
    );
  });
});
