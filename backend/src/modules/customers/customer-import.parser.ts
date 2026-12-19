/**
 * Customer CSV import — parsing and row validation (task 2.3, slice A).
 *
 * Pure functions only: no database, no Express. The service decides what is a
 * duplicate; this file decides what a row *is*. The parser is hand-written on
 * purpose (no new dependency) and follows RFC 4180: quoted fields, doubled
 * quotes, commas/newlines inside quotes, CRLF or LF line endings.
 */

export const MAX_IMPORT_ROWS = 1000;
export const MAX_IMPORT_CSV_CHARS = 1_000_000;
// Address columns are optional. When a row has an address but no label or
// country column, these are used. The backend has no company country, and the
// launch market is the USA, so US is the default.
export const DEFAULT_ADDRESS_LABEL = "Service address";
export const DEFAULT_COUNTRY_CODE = "US";

export type ImportFileErrorCode =
  | "IMPORT_EMPTY"
  | "IMPORT_BAD_FILE"
  | "IMPORT_NO_NAME_COLUMN"
  | "IMPORT_TOO_MANY_ROWS";

/** The whole file is unusable (as opposed to one bad row). */
export class ImportFileError extends Error {
  constructor(
    public readonly code: ImportFileErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ImportFileError";
  }
}

type ImportField =
  | "firstName"
  | "lastName"
  | "fullName"
  | "email"
  | "phone"
  | "line1"
  | "line2"
  | "city"
  | "region"
  | "postalCode"
  | "country"
  | "notes";

// Keys are normalised header text: lower-case, letters and digits only.
const FIELD_ALIASES: Record<ImportField, readonly string[]> = {
  firstName: ["firstname", "first", "givenname", "fname"],
  lastName: ["lastname", "last", "surname", "familyname", "lname"],
  fullName: [
    "name",
    "fullname",
    "customer",
    "customername",
    "displayname",
    "contactname",
  ],
  email: ["email", "emailaddress", "mail", "mainemail"],
  phone: [
    "phone",
    "phonenumber",
    "mainphone",
    "mobile",
    "mobilephone",
    "mobilenumber",
    "cell",
    "cellphone",
    "telephone",
    "tel",
  ],
  line1: [
    "address",
    "address1",
    "addressline1",
    "street",
    "street1",
    "streetaddress",
    "serviceaddress",
  ],
  line2: ["address2", "addressline2", "street2", "apt", "unit", "suite"],
  city: ["city", "town"],
  region: ["state", "province", "region", "stateprovince"],
  postalCode: ["zip", "zipcode", "postal", "postalcode", "postcode"],
  country: ["country", "countrycode"],
  notes: ["notes", "note", "comments", "comment", "memo"],
};

const HEADER_LOOKUP: ReadonlyMap<string, ImportField> = new Map(
  (Object.keys(FIELD_ALIASES) as ImportField[]).flatMap((field) =>
    FIELD_ALIASES[field].map((alias) => [alias, field] as const),
  ),
);

const COUNTRY_NAMES: Readonly<Record<string, string>> = {
  usa: "US",
  "united states": "US",
  "united states of america": "US",
  canada: "CA",
  pakistan: "PK",
  uk: "GB",
  "united kingdom": "GB",
  "great britain": "GB",
};

export interface ImportAddress {
  label: string;
  line1: string;
  line2?: string;
  city: string;
  region?: string;
  postalCode?: string;
  countryCode: string;
}

/** Lower-cased lookup keys used to spot duplicates. */
export interface ImportKeys {
  email?: string;
  phoneDigits?: string;
  nameAddress?: string;
}

export interface NormalizedImportRow {
  firstName: string;
  lastName: string;
  email?: string;
  phone?: string;
  notes?: string;
  address?: ImportAddress;
  keys: ImportKeys;
}

export type ParsedImportRow =
  | { rowNumber: number; name?: string; ok: true; value: NormalizedImportRow }
  | { rowNumber: number; name?: string; ok: false; reason: string };

export interface ParsedImport {
  rows: ParsedImportRow[];
  ignoredColumns: string[];
}

function stripControlChars(value: string): string {
  let cleaned = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code >= 32 || code === 9 || code === 10 || code === 13) {
      cleaned += char;
    }
  }
  return cleaned;
}

function clean(value: string | undefined): string {
  return stripControlChars(value ?? "").trim();
}

function detectDelimiter(text: string): string {
  const counts: Record<string, number> = { ",": 0, ";": 0, "\t": 0 };
  let inQuotes = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && (char === "\n" || char === "\r")) {
      break;
    } else if (!inQuotes && char in counts) {
      counts[char] = (counts[char] ?? 0) + 1;
    }
  }
  let best = ",";
  for (const candidate of [";", "\t"]) {
    if ((counts[candidate] ?? 0) > (counts[best] ?? 0)) {
      best = candidate;
    }
  }
  return best;
}

/** Splits CSV text into records of fields. Throws if a quote never closes. */
export function parseCsv(input: string): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const delimiter = detectDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (inQuotes) {
      if (char === '"') {
        if (text.charAt(index + 1) === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"' && field === "") {
      inQuotes = true;
    } else if (char === delimiter) {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text.charAt(index + 1) === "\n") {
        index += 1;
      }
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }

  if (inQuotes) {
    throw new ImportFileError(
      "IMPORT_BAD_FILE",
      "This file has a quotation mark that is never closed. Please check it and try again.",
    );
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export function normalizeHeader(header: string): string {
  return header.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Lower-case, no punctuation, single spaces — for comparing names/addresses. */
export function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[.,#]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function digitsOnly(value: string): string {
  return value.replace(/\D/g, "");
}

export function nameAddressKey(
  firstName: string,
  lastName: string,
  line1: string,
): string {
  return [firstName, lastName, line1].map(normalizeText).join("|");
}

function splitFullName(full: string): { first: string; last: string } | null {
  const value = full.replace(/\s+/g, " ").trim();
  if (value.includes(",")) {
    const [last = "", ...rest] = value.split(",");
    const first = rest.join(" ").trim();
    return first && last.trim() ? { first, last: last.trim() } : null;
  }
  const split = value.lastIndexOf(" ");
  if (split <= 0) {
    return null;
  }
  return { first: value.slice(0, split), last: value.slice(split + 1) };
}

function resolveCountry(raw: string): string | null {
  if (!raw) {
    return DEFAULT_COUNTRY_CODE;
  }
  if (/^[a-z]{2}$/i.test(raw)) {
    return raw.toUpperCase();
  }
  return COUNTRY_NAMES[raw.toLowerCase()] ?? null;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Cells = Partial<Record<ImportField, string>>;
type RowResult =
  | { ok: true; value: NormalizedImportRow }
  | { ok: false; reason: string };

const NEEDS_KEY_REASON =
  "Add an email, phone, or address so we can tell if this customer already exists.";

function fail(reason: string): RowResult {
  return { ok: false, reason };
}

function resolveName(
  cells: Cells,
): { first: string; last: string } | { error: string } {
  const first = cells.firstName ?? "";
  const last = cells.lastName ?? "";
  if (first && last) {
    return { first, last };
  }
  if (cells.fullName) {
    const split = splitFullName(cells.fullName);
    if (split) {
      return { first: split.first, last: split.last };
    }
  }
  if (!first && !last && !cells.fullName) {
    return { error: "This row has no name." };
  }
  return {
    error: "We need both a first and a last name for each customer.",
  };
}

function validateRow(cells: Cells): { name?: string; result: RowResult } {
  const name = resolveName(cells);
  if ("error" in name) {
    return { result: fail(name.error) };
  }
  const displayName = `${name.first} ${name.last}`;
  const done = (result: RowResult) => ({ name: displayName, result });

  if (name.first.length > 80 || name.last.length > 80) {
    return done(fail("A name is too long (80 characters maximum)."));
  }

  let email: string | undefined;
  if (cells.email) {
    email = cells.email.toLowerCase();
    if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
      return done(fail("That email address doesn't look right."));
    }
  }

  let phone: string | undefined;
  let phoneDigits: string | undefined;
  if (cells.phone) {
    phoneDigits = digitsOnly(cells.phone);
    if (cells.phone.length > 40 || phoneDigits.length < 7) {
      return done(fail("That phone number doesn't look right."));
    }
    phone = cells.phone;
  }

  if (cells.notes && cells.notes.length > 2000) {
    return done(fail("The notes are too long (2000 characters maximum)."));
  }

  let address: ImportAddress | undefined;
  const hasAddressFields = Boolean(
    cells.line1 ||
      cells.line2 ||
      cells.city ||
      cells.region ||
      cells.postalCode,
  );
  if (hasAddressFields) {
    if (!cells.line1 || !cells.city) {
      return done(
        fail("An address needs both a street and a city, or leave it blank."),
      );
    }
    if (
      cells.line1.length > 160 ||
      (cells.line2?.length ?? 0) > 160 ||
      cells.city.length > 80 ||
      (cells.region?.length ?? 0) > 80 ||
      (cells.postalCode?.length ?? 0) > 20
    ) {
      return done(fail("Part of the address is too long."));
    }
    const countryCode = resolveCountry(cells.country ?? "");
    if (!countryCode) {
      return done(
        fail(
          "We don't recognise that country. Use a 2-letter code such as US.",
        ),
      );
    }
    address = {
      label: DEFAULT_ADDRESS_LABEL,
      line1: cells.line1,
      line2: cells.line2 || undefined,
      city: cells.city,
      region: cells.region || undefined,
      postalCode: cells.postalCode || undefined,
      countryCode,
    };
  }

  const keys: ImportKeys = {
    email,
    phoneDigits,
    nameAddress: address
      ? nameAddressKey(name.first, name.last, address.line1)
      : undefined,
  };
  if (!keys.email && !keys.phoneDigits && !keys.nameAddress) {
    return done(fail(NEEDS_KEY_REASON));
  }

  return done({
    ok: true,
    value: {
      firstName: name.first,
      lastName: name.last,
      email,
      phone,
      notes: cells.notes || undefined,
      address,
      keys,
    },
  });
}

/**
 * Parses a whole CSV file into per-row outcomes. Throws ImportFileError only
 * when the file as a whole cannot be used; a bad row never throws.
 */
export function parseCustomerImport(csv: string): ParsedImport {
  const records = parseCsv(csv);
  const headerRecord = records[0];
  if (!headerRecord || records.every((r) => r.every((c) => !clean(c)))) {
    throw new ImportFileError("IMPORT_EMPTY", "This file is empty.");
  }

  const columns = new Map<ImportField, number[]>();
  const ignoredColumns: string[] = [];
  headerRecord.forEach((header, index) => {
    const label = clean(header);
    const field = HEADER_LOOKUP.get(normalizeHeader(label));
    if (field) {
      columns.set(field, [...(columns.get(field) ?? []), index]);
    } else if (label) {
      ignoredColumns.push(label);
    }
  });

  if (
    !columns.has("fullName") &&
    !(columns.has("firstName") && columns.has("lastName"))
  ) {
    throw new ImportFileError(
      "IMPORT_NO_NAME_COLUMN",
      "We couldn't find a name column. Add a 'First Name' and 'Last Name' column, or a single 'Name' column.",
    );
  }

  const dataRecords = records
    .slice(1)
    .map((record, offset) => ({ record, rowNumber: offset + 2 }))
    .filter(({ record }) => record.some((cell) => clean(cell) !== ""));

  if (dataRecords.length === 0) {
    throw new ImportFileError(
      "IMPORT_EMPTY",
      "This file has a header row but no customers.",
    );
  }
  if (dataRecords.length > MAX_IMPORT_ROWS) {
    throw new ImportFileError(
      "IMPORT_TOO_MANY_ROWS",
      `This file has ${dataRecords.length} customers. Please import at most ${MAX_IMPORT_ROWS} at a time.`,
    );
  }

  const rows = dataRecords.map(({ record, rowNumber }): ParsedImportRow => {
    const cells: Cells = {};
    for (const [field, indexes] of columns) {
      const value = indexes
        .map((index) => clean(record[index]))
        .find((candidate) => candidate !== "");
      if (value) {
        cells[field] = value;
      }
    }
    const { name, result } = validateRow(cells);
    return { rowNumber, name, ...result };
  });

  return { rows, ignoredColumns };
}
