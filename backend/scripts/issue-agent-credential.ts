import "dotenv/config";
import { parseArgs } from "node:util";

/**
 * Phase 3.1, Batch D - provision the AI voice agent for one shop.
 *
 * Done-for-you onboarding, run by a person who has the database environment.
 * Not an API and not an owner feature.
 *
 *   Issue a key (also sets the shop's agent number):
 *     tsx scripts/issue-agent-credential.ts --company <uuid> \
 *       --phone +15551234567 --label "Retell main line"
 *   List keys (prefix, label, dates; never a hash or a key):
 *     tsx scripts/issue-agent-credential.ts --company <uuid> --list
 *   Revoke a key (id comes from --list):
 *     tsx scripts/issue-agent-credential.ts --revoke <credentialId>
 *
 * A shop is named by --company <uuid> or --company-slug <slug>. Not by name:
 * names are not unique, and a key for the wrong shop sends its calls to the
 * wrong account.
 *
 * It refuses to touch any database until AERA_CONFIRM_DB_HOST is set to the
 * host of DATABASE_URL, so a stray .env can never point it at production by
 * accident. Only the host name is ever printed, never the connection string.
 */

const USAGE = `Usage:
  tsx scripts/issue-agent-credential.ts (--company <uuid> | --company-slug <slug>) --phone <E.164> --label <text> [--replace-number]
  tsx scripts/issue-agent-credential.ts (--company <uuid> | --company-slug <slug>) --list
  tsx scripts/issue-agent-credential.ts --revoke <credentialId>

Required for every run:
  AERA_CONFIRM_DB_HOST=<host of DATABASE_URL>   (the script prints the host it would use)`;

const { values } = (() => {
  try {
    return parseArgs({
      options: {
        company: { type: "string" },
        "company-slug": { type: "string" },
        phone: { type: "string" },
        label: { type: "string" },
        revoke: { type: "string" },
        list: { type: "boolean", default: false },
        "replace-number": { type: "boolean", default: false },
        help: { type: "boolean", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Invalid arguments");
    console.error(USAGE);
    process.exit(2);
  }
})();

function usageError(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

const hasCompany = values.company !== undefined;
const hasSlug = values["company-slug"] !== undefined;
if (hasCompany && hasSlug) {
  usageError("Give --company or --company-slug, not both.");
}
const selector = hasCompany
  ? { id: values.company as string }
  : hasSlug
    ? { slug: values["company-slug"] as string }
    : null;

type Mode =
  | { kind: "revoke"; credentialId: string }
  | { kind: "list" }
  | { kind: "issue"; phone: string; label: string; replaceNumber: boolean };

function chooseMode(): Mode {
  const wantsRevoke = values.revoke !== undefined;
  if (
    wantsRevoke &&
    (values.list || selector || values.phone || values.label)
  ) {
    usageError("--revoke takes only the credential id.");
  }
  if (wantsRevoke) return { kind: "revoke", credentialId: values.revoke! };

  if (values.list) {
    if (!selector) usageError("--list needs --company or --company-slug.");
    if (values.phone || values.label || values["replace-number"]) {
      usageError("--list takes only the company.");
    }
    return { kind: "list" };
  }

  if (!selector || !values.phone || !values.label) {
    usageError(
      "Issuing a key needs a company, --phone and --label (or use --list / --revoke).",
    );
  }
  return {
    kind: "issue",
    phone: values.phone,
    label: values.label,
    replaceNumber: values["replace-number"] === true,
  };
}

const mode = chooseMode();

/** Host name only. Never echoes the connection string or any part of it but the host. */
function targetHost(): string | null {
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  try {
    return new URL(url).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

const host = targetHost();
if (host === null) {
  console.error(
    "DATABASE_URL is missing or is not a valid URL. Nothing was changed.",
  );
  process.exit(1);
}
if (process.env.AERA_CONFIRM_DB_HOST?.trim().toLowerCase() !== host) {
  console.error(`Target database host: ${host}`);
  console.error(
    `Refusing to run. If that is the database you mean, run again with AERA_CONFIRM_DB_HOST=${host}`,
  );
  console.error("Nothing was changed.");
  process.exit(1);
}
console.log(`Database host: ${host} (confirmed)`);

/** Removes the connection strings from text before it is printed. */
function scrub(text: string): string {
  let out = text;
  for (const name of ["DATABASE_URL", "DIRECT_URL"] as const) {
    const secret = process.env[name];
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return out;
}

function formatDate(value: Date | null): string {
  return value ? value.toISOString() : "-";
}

// Only now are the application modules (and so the database client) loaded.
const { AppError } = await import("../src/common/errors.js");
const { prisma } = await import("../src/db/prisma.js");
const provisioning = await import("../src/modules/agent/agent.provisioning.js");

try {
  if (mode.kind === "issue") {
    const result = await provisioning.provisionAgent({
      company: selector!,
      phone: mode.phone,
      label: mode.label,
      replaceNumber: mode.replaceNumber,
    });
    console.log("");
    console.log(`Company:       ${result.company.name} (${result.company.id})`);
    console.log(
      `Agent number:  ${result.agentPhoneE164}${result.numberChanged ? " (set by this run)" : " (already set)"}`,
    );
    console.log(
      `Credential:    ${result.credential.id}  prefix ${result.credential.keyPrefix}  label "${result.credential.label}"`,
    );
    console.log("");
    console.log("================ SAVE THIS KEY NOW ================");
    console.log(result.credential.key);
    console.log("====================================================");
    console.log(
      "This is the only time the key is shown. It is stored only as a hash and cannot be recovered or shown again.",
    );
    console.log(
      "Put it in the agent platform's secret store now. If it is lost, revoke it (--revoke) and issue a new one.",
    );
  } else if (mode.kind === "list") {
    const listing = await provisioning.listAgentCredentials(selector!);
    console.log(
      `Company: ${listing.company.name} (${listing.company.id})  agent number: ${listing.company.agentPhoneE164 ?? "not set"}`,
    );
    if (listing.credentials.length === 0) {
      console.log("No agent keys.");
    } else {
      console.table(
        listing.credentials.map((credential) => ({
          id: credential.id,
          prefix: credential.keyPrefix,
          label: credential.label,
          created: formatDate(credential.createdAt),
          revoked: formatDate(credential.revokedAt),
        })),
      );
    }
  } else {
    const result = await provisioning.revokeAgentCredentialById(
      mode.credentialId,
    );
    console.log(
      result.revoked
        ? `Revoked ${result.credential.id} (prefix ${result.credential.keyPrefix}, label "${result.credential.label}").`
        : `Already revoked: ${result.credential.id}. Nothing changed.`,
    );
  }
} catch (error) {
  if (error instanceof AppError) {
    console.error(`Error (${error.code}): ${scrub(error.message)}`);
  } else {
    console.error(
      `Unexpected error: ${scrub(error instanceof Error ? error.message : String(error))}`,
    );
  }
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
