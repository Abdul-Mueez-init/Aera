/**
 * Phase 3.1, Batch D - operator provisioning for the AI voice agent.
 *
 * The CLI (scripts/issue-agent-credential.ts) is a thin shell around these
 * functions, and tests/agent-e2e.test.ts drives the same functions, so what
 * the proof exercises is what an operator runs. There are deliberately no
 * routes and no owner-facing API for any of this: a human with database
 * access sets a shop up during done-for-you onboarding.
 *
 * Everything here goes through the Batch A services (issueAgentCredential,
 * revokeAgentCredential, setCompanyAgentPhone). This file adds only company
 * lookup and the checks that make a mistake on a live database unlikely. The
 * plaintext key is returned once, to the caller; it is never logged here.
 */
import { z } from "zod";
import { AppError } from "../../common/errors.js";
import { prisma } from "../../db/prisma.js";
import {
  MAX_ACTIVE_AGENT_CREDENTIALS,
  issueAgentCredential,
  normalizeE164,
  revokeAgentCredential,
  setCompanyAgentPhone,
  type IssuedAgentCredential,
} from "./agent.credentials.js";

/**
 * How an operator names a shop. An id or a slug only: `Company.name` is not
 * unique, and a key issued to the wrong "Cool Air LLC" would route another
 * shop's calls into the wrong account.
 */
export type CompanySelector = { id: string } | { slug: string };

export interface ProvisionedCompany {
  id: string;
  name: string;
  slug: string;
  agentPhoneE164: string | null;
  cancelledAt: Date | null;
}

const uuidSchema = z.uuid();

export async function resolveCompany(
  selector: CompanySelector,
): Promise<ProvisionedCompany> {
  if ("id" in selector && !uuidSchema.safeParse(selector.id).success) {
    throw new AppError(
      "VALIDATION_FAILED",
      "The company id must be a UUID",
      422,
    );
  }
  const company = await prisma.company.findUnique({
    where: "id" in selector ? { id: selector.id } : { slug: selector.slug },
    select: {
      id: true,
      name: true,
      slug: true,
      agentPhoneE164: true,
      cancelledAt: true,
    },
  });
  if (!company) {
    throw new AppError("RESOURCE_NOT_FOUND", "Company not found", 404);
  }
  return company;
}

export interface ProvisionInput {
  company: CompanySelector;
  /** Must already be E.164; nothing is reformatted. */
  phone: string;
  label: string;
  /** Needed to move a company that already has a different agent number. */
  replaceNumber?: boolean;
}

export interface ProvisionResult {
  company: { id: string; name: string };
  agentPhoneE164: string;
  /** True when this run changed Company.agentPhoneE164. */
  numberChanged: boolean;
  credential: IssuedAgentCredential;
}

/**
 * Sets the company's agent number and issues one key.
 *
 * Every refusal that can be decided by reading happens BEFORE the first write,
 * so a refused run changes nothing. The one case that cannot be decided up
 * front is a race on the unique number or the key limit; the services enforce
 * both atomically, and the order (number, then key) means a failure between
 * the two leaves only a number set, which re-running the same command repairs.
 */
export async function provisionAgent(
  input: ProvisionInput,
): Promise<ProvisionResult> {
  const phone = normalizeE164(input.phone);
  if (phone === null) {
    throw new AppError(
      "AGENT_NUMBER_INVALID",
      "The agent number must be in E.164 format, for example +15551234567",
      422,
    );
  }
  const company = await resolveCompany(input.company);

  if (company.cancelledAt !== null) {
    throw new AppError(
      "COMPANY_CANCELLED",
      "This company is cancelled and takes no new agent work",
      409,
    );
  }
  if (
    company.agentPhoneE164 !== null &&
    company.agentPhoneE164 !== phone &&
    !input.replaceNumber
  ) {
    throw new AppError(
      "AGENT_NUMBER_EXISTS",
      `This company already has the agent number ${company.agentPhoneE164}. Changing it re-routes its calls; pass --replace-number to do that on purpose.`,
      409,
    );
  }
  const takenElsewhere = await prisma.company.findFirst({
    where: { agentPhoneE164: phone, id: { not: company.id } },
    select: { id: true },
  });
  if (takenElsewhere) {
    throw new AppError(
      "AGENT_NUMBER_IN_USE",
      "That number is already assigned to another company",
      409,
    );
  }
  const active = await prisma.agentCredential.count({
    where: { companyId: company.id, revokedAt: null },
  });
  if (active >= MAX_ACTIVE_AGENT_CREDENTIALS) {
    throw new AppError(
      "AGENT_CREDENTIAL_LIMIT",
      `This company already has ${MAX_ACTIVE_AGENT_CREDENTIALS} active agent keys. Revoke one first (--list shows them).`,
      409,
    );
  }

  const numberChanged = company.agentPhoneE164 !== phone;
  if (numberChanged) {
    await setCompanyAgentPhone(company.id, phone);
  }
  try {
    const credential = await issueAgentCredential({
      companyId: company.id,
      label: input.label,
    });
    return {
      company: { id: company.id, name: company.name },
      agentPhoneE164: phone,
      numberChanged,
      credential,
    };
  } catch (error) {
    if (!numberChanged) throw error;
    const reason =
      error instanceof AppError ? error.message : "an unexpected error";
    throw new AppError(
      "AGENT_PROVISION_PARTIAL",
      `The agent number was set, but issuing the key failed: ${reason}. Run the same command again to retry.`,
      500,
    );
  }
}

export interface AgentCredentialListing {
  company: { id: string; name: string; agentPhoneE164: string | null };
  credentials: Array<{
    id: string;
    keyPrefix: string;
    label: string;
    createdAt: Date;
    revokedAt: Date | null;
  }>;
}

/**
 * Lists a company's keys. The select is explicit: the stored hash is never
 * read, and the plaintext key does not exist anywhere to be read.
 */
export async function listAgentCredentials(
  selector: CompanySelector,
): Promise<AgentCredentialListing> {
  const company = await resolveCompany(selector);
  const credentials = await prisma.agentCredential.findMany({
    where: { companyId: company.id },
    select: {
      id: true,
      keyPrefix: true,
      label: true,
      createdAt: true,
      revokedAt: true,
    },
    orderBy: { createdAt: "asc" },
  });
  return {
    company: {
      id: company.id,
      name: company.name,
      agentPhoneE164: company.agentPhoneE164,
    },
    credentials,
  };
}

/**
 * Revokes one key by its id (the id --list prints). The company is read from
 * the credential, so the operator cannot pair a key with the wrong shop.
 * Repeating it is safe: `revoked` is false when it was already revoked.
 */
export async function revokeAgentCredentialById(credentialId: string): Promise<{
  credential: { id: string; keyPrefix: string; label: string };
  companyId: string;
  revoked: boolean;
}> {
  if (!uuidSchema.safeParse(credentialId).success) {
    throw new AppError(
      "VALIDATION_FAILED",
      "The credential id must be a UUID",
      422,
    );
  }
  const credential = await prisma.agentCredential.findUnique({
    where: { id: credentialId },
    select: { id: true, companyId: true, keyPrefix: true, label: true },
  });
  if (!credential) {
    throw new AppError("RESOURCE_NOT_FOUND", "Agent credential not found", 404);
  }
  const { revoked } = await revokeAgentCredential(
    credential.companyId,
    credential.id,
  );
  return {
    credential: {
      id: credential.id,
      keyPrefix: credential.keyPrefix,
      label: credential.label,
    },
    companyId: credential.companyId,
    revoked,
  };
}
