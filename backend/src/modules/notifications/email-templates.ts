import { prisma } from "../../db/prisma.js";
import { logger } from "../../common/logger.js";
import type { EmailMessage } from "./email.port.js";
// Type-only import: erased at compile time, so this does not create a
// runtime circular dependency with notification.port.ts (which imports
// this module's `buildNotificationEmail`).
import type { NotificationEvent } from "./notification.port.js";
import { getRequestUrgency } from "./request-urgency.js";

function formatMoney(minor: bigint, currency: string): string {
  return `${(Number(minor) / 100).toFixed(2)} ${currency}`;
}

function formatDate(date: Date | null): string {
  if (!date) return "to be scheduled";
  return date.toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

// Small, brand-consistent HTML shell (design.md colors: canvas/surface/ink/
// accent). Deliberately plain — no gradients, no decorative motion — this
// is transactional email, not marketing.
//
// Callers pass plain text only. Everything is HTML-escaped here, so a name,
// title or note typed by a user (or written by the phone assistant) can never
// become markup. The text part is left as typed.
type ShellLine = string | { highlight: string };

function renderShell(
  title: string,
  lines: ShellLine[],
): Pick<EmailMessage, "html" | "text"> {
  const paragraph = (line: ShellLine) =>
    typeof line === "string"
      ? escapeHtml(line)
      : `<strong style="font-size:24px;letter-spacing:0.12em;color:#151917;">${escapeHtml(line.highlight)}</strong>`;
  const html = `<div style="font-family:-apple-system,Inter,Helvetica,Arial,sans-serif;background:#F6F5F1;padding:32px;">
  <div style="max-width:480px;margin:0 auto;background:#FFFFFF;border:1px solid #DCE0DB;border-radius:18px;padding:32px;">
    <p style="font-size:12px;font-weight:650;letter-spacing:0.05em;text-transform:uppercase;color:#1E5A58;margin:0 0 16px;">Aera</p>
    <h1 style="font-size:20px;font-weight:650;color:#151917;margin:0 0 16px;">${escapeHtml(title)}</h1>
    ${lines.map((line) => `<p style="font-size:15px;line-height:1.5;color:#343B37;margin:0 0 12px;">${paragraph(line)}</p>`).join("\n    ")}
  </div>
</div>`;
  const text = [
    title,
    "",
    ...lines.map((line) => (typeof line === "string" ? line : line.highlight)),
  ].join("\n");
  return { html, text };
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * The password-reset code email. Sent directly by the auth module (not via
 * NotificationEvent): it is addressed to someone who is not signed in, so it
 * has no company or record to look up.
 */
export function buildPasswordResetEmail(input: {
  to: string;
  firstName: string;
  code: string;
  ttlMinutes: number;
}): EmailMessage {
  const subject = "Your Aera password reset code";
  const greeting = `Hi ${input.firstName},`;
  const intro = "Enter this code in the Aera app to choose a new password:";
  const outro = `The code works once and expires in ${input.ttlMinutes} minutes. If you did not ask for this, ignore this email: your password has not changed.`;

  const { html } = renderShell(subject, [
    greeting,
    intro,
    { highlight: input.code },
    outro,
  ]);
  const text = [subject, "", greeting, intro, "", input.code, "", outro].join(
    "\n",
  );
  return { to: input.to, subject, html, text };
}

/** Sent after a successful reset so an account owner notices a hijack. */
export function buildPasswordChangedEmail(input: {
  to: string;
  firstName: string;
}): EmailMessage {
  const subject = "Your Aera password was changed";
  const lines = [
    `Hi ${input.firstName},`,
    "Your Aera password was just changed and you were signed out on every device.",
    "If this was not you, request a password reset right away and contact your company administrator.",
  ];
  const { html } = renderShell(subject, lines);
  const text = [subject, "", ...lines].join("\n");
  return { to: input.to, subject, html, text };
}

/**
 * Builds the email for one notification event, or returns null when there's
 * nothing worth sending (the referenced record is gone/cross-tenant, or the
 * event type has no email template). Callers should treat null as "skip",
 * not as an error.
 */
export async function buildNotificationEmail(
  event: NotificationEvent,
  recipient: { email: string; firstName: string },
): Promise<EmailMessage | null> {
  switch (event.type) {
    case "JOB_SCHEDULED":
    case "JOB_RESCHEDULED":
    case "JOB_ASSIGNED": {
      if (!event.jobId) return null;
      const job = await prisma.job.findFirst({
        where: { id: event.jobId, companyId: event.companyId },
        select: {
          jobNumber: true,
          serviceType: true,
          scheduledStart: true,
          customer: { select: { firstName: true, lastName: true } },
        },
      });
      if (!job) return null;

      const verb =
        event.type === "JOB_ASSIGNED"
          ? "assigned to you"
          : event.type === "JOB_RESCHEDULED"
            ? "rescheduled"
            : "scheduled";
      const subject = `Job #${job.jobNumber} ${verb}`;
      const { html, text } = renderShell(subject, [
        `${job.serviceType} for ${job.customer.firstName} ${job.customer.lastName}.`,
        `Scheduled: ${formatDate(job.scheduledStart)}.`,
      ]);
      return { to: recipient.email, subject, html, text };
    }

    case "QUOTE_SENT":
    case "QUOTE_APPROVED":
    case "QUOTE_DECLINED": {
      if (!event.quoteId) return null;
      const quote = await prisma.quote.findFirst({
        where: { id: event.quoteId, companyId: event.companyId },
        select: {
          totalMinor: true,
          currency: true,
          customer: { select: { firstName: true, lastName: true } },
        },
      });
      if (!quote) return null;

      const verb =
        event.type === "QUOTE_APPROVED"
          ? "approved"
          : event.type === "QUOTE_DECLINED"
            ? "declined"
            : "sent";
      const subject = `Quote ${verb}`;
      const { html, text } = renderShell(
        `${subject} — ${formatMoney(quote.totalMinor, quote.currency)}`,
        [
          `Customer: ${quote.customer.firstName} ${quote.customer.lastName}.`,
          `Total: ${formatMoney(quote.totalMinor, quote.currency)}.`,
        ],
      );
      return { to: recipient.email, subject, html, text };
    }

    case "INVOICE_ISSUED": {
      if (!event.invoiceId) return null;
      const invoice = await prisma.invoice.findFirst({
        where: { id: event.invoiceId, companyId: event.companyId },
        select: {
          invoiceNumber: true,
          totalMinor: true,
          currency: true,
          dueAt: true,
          customer: { select: { firstName: true, lastName: true } },
        },
      });
      if (!invoice) return null;

      const subject = `Invoice ${invoice.invoiceNumber} issued`;
      const { html, text } = renderShell(subject, [
        `Customer: ${invoice.customer.firstName} ${invoice.customer.lastName}.`,
        `Amount due: ${formatMoney(invoice.totalMinor, invoice.currency)}.`,
        `Due: ${formatDate(invoice.dueAt)}.`,
      ]);
      return { to: recipient.email, subject, html, text };
    }

    case "INVOICE_PAYMENT_REMINDER": {
      if (!event.invoiceId) return null;
      const invoice = await prisma.invoice.findFirst({
        where: { id: event.invoiceId, companyId: event.companyId },
        select: {
          invoiceNumber: true,
          status: true,
          balanceDueMinor: true,
          currency: true,
          dueAt: true,
          customer: { select: { firstName: true, lastName: true } },
        },
      });
      if (!invoice) return null;
      if (
        invoice.balanceDueMinor <= BigInt(0) ||
        invoice.status === "PAID" ||
        invoice.status === "VOID"
      ) {
        return null;
      }

      const subject = `Payment overdue: invoice ${invoice.invoiceNumber}`;
      const { html, text } = renderShell(subject, [
        `Customer: ${invoice.customer.firstName} ${invoice.customer.lastName}.`,
        `Balance due: ${formatMoney(invoice.balanceDueMinor, invoice.currency)}.`,
        `Was due: ${formatDate(invoice.dueAt)}.`,
      ]);
      return { to: recipient.email, subject, html, text };
    }

    case "REQUEST_SUBMITTED":
    case "REQUEST_INFO_PROVIDED":
    case "REQUEST_STATUS_CHANGED": {
      if (!event.requestId) return null;
      const request = await prisma.serviceRequest.findFirst({
        where: { id: event.requestId, companyId: event.companyId },
        select: {
          requestNumber: true,
          title: true,
          status: true,
          priority: true,
          customer: { select: { firstName: true, lastName: true } },
        },
      });
      if (!request) return null;

      // Phase 3.3: only a NEW request carries the urgency label; replies and
      // status changes read exactly as before.
      const urgency =
        event.type === "REQUEST_SUBMITTED"
          ? await getRequestUrgency({
              companyId: event.companyId,
              requestId: event.requestId,
              priority: request.priority,
            })
          : null;
      const subject =
        event.type === "REQUEST_SUBMITTED"
          ? urgency === "SAFETY"
            ? `SAFETY CALL: service request #${request.requestNumber}`
            : urgency === "URGENT"
              ? `URGENT: new service request #${request.requestNumber}`
              : `New service request #${request.requestNumber}`
          : event.type === "REQUEST_INFO_PROVIDED"
            ? `Customer replied on request #${request.requestNumber}`
            : `Service request #${request.requestNumber} updated`;
      const urgencyLines =
        urgency === "SAFETY"
          ? [
              "Life-safety call: the phone assistant gave the caller emergency safety instructions. Call the customer back right away. No arrival time has been promised.",
            ]
          : urgency === "URGENT"
            ? [
                "Marked urgent. Please contact the customer and confirm a time as soon as possible.",
              ]
            : [];
      const { html, text } = renderShell(subject, [
        ...urgencyLines,
        `${request.title} — ${request.customer.firstName} ${request.customer.lastName}.`,
        `Status: ${request.status.replace(/_/g, " ").toLowerCase()}.`,
      ]);
      return { to: recipient.email, subject, html, text };
    }

    case "JOB_CHANGE_REQUEST_SUBMITTED":
    case "JOB_REVIEW_CHANGES_REQUESTED": {
      if (!event.jobId) return null;
      const job = await prisma.job.findFirst({
        where: { id: event.jobId, companyId: event.companyId },
        select: {
          jobNumber: true,
          serviceType: true,
          reviewNote: true,
          customer: { select: { firstName: true, lastName: true } },
        },
      });
      if (!job) return null;

      const subject =
        event.type === "JOB_CHANGE_REQUEST_SUBMITTED"
          ? `Change request on job #${job.jobNumber}`
          : `Changes requested on job #${job.jobNumber}`;
      const lines = [
        `${job.serviceType} for ${job.customer.firstName} ${job.customer.lastName}.`,
      ];
      if (job.reviewNote) lines.push(`Note: ${job.reviewNote}`);
      const { html, text } = renderShell(subject, lines);
      return { to: recipient.email, subject, html, text };
    }

    case "INVOICE_DISPUTE_OPENED":
    case "INVOICE_DISPUTE_RESOLVED": {
      if (!event.invoiceId) return null;
      const dispute = event.disputeId
        ? await prisma.invoiceDispute.findFirst({
            where: { id: event.disputeId, companyId: event.companyId },
            select: {
              reason: true,
              status: true,
              resolution: true,
              invoice: { select: { invoiceNumber: true } },
            },
          })
        : null;
      const invoiceNumber = dispute?.invoice.invoiceNumber ?? event.invoiceId;
      const opened = event.type === "INVOICE_DISPUTE_OPENED";
      const subject = opened
        ? `Dispute opened on invoice ${invoiceNumber}`
        : `Dispute resolved on invoice ${invoiceNumber}`;
      const lines = [
        opened
          ? `A customer disputed invoice ${invoiceNumber} (${(dispute?.reason ?? "OTHER").replace(/_/g, " ").toLowerCase()}).`
          : `The dispute on invoice ${invoiceNumber} was resolved${dispute?.resolution ? ` as ${dispute.resolution.toLowerCase()}` : ""}.`,
      ];
      const { html, text } = renderShell(subject, lines);
      return { to: recipient.email, subject, html, text };
    }

    default:
      // Safety net for a future NotificationEventType (e.g. an eventual
      // INVOICE_PAYMENT_REMINDER) added to the union without a template yet
      // — skip rather than throw, so a queue retry loop can't get stuck.
      logger.warn(
        { eventType: event.type },
        "No email template for this notification event type; skipping",
      );
      return null;
  }
}
