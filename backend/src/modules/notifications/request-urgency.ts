/**
 * Phase 3.3 - how urgent a service request should LOOK in a staff notification.
 *
 * The request's priority is the source of truth for "urgent": only a request
 * whose priority is URGENT is ever labelled. SAFETY is a refinement of that: it
 * is shown only when the request is still URGENT AND the voice agent recorded
 * triage SAFETY on the request's CREATED event (agent.write.service.ts). So a
 * request whose priority staff later lowered is never labelled, and a label can
 * never be stronger than the data behind it. No schema change: the triage level
 * is read from the existing ServiceRequestEvent.metadata Json.
 */
import { prisma } from "../../db/prisma.js";

export type RequestUrgency = "SAFETY" | "URGENT";

export async function getRequestUrgency(input: {
  companyId: string;
  requestId: string;
  priority: string;
}): Promise<RequestUrgency | null> {
  if (input.priority !== "URGENT") return null;

  const created = await prisma.serviceRequestEvent.findFirst({
    where: {
      companyId: input.companyId,
      requestId: input.requestId,
      type: "CREATED",
    },
    orderBy: { createdAt: "asc" },
    select: { metadata: true },
  });
  const metadata = created?.metadata;
  const triage =
    typeof metadata === "object" && metadata !== null && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>).triage
      : undefined;
  return triage === "SAFETY" ? "SAFETY" : "URGENT";
}
