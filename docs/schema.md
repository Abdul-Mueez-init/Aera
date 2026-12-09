# Aera — Database Schema Documentation

> Source of truth: `backend/prisma/schema.prisma` at commit `6c35294` (repo `Abdul-Mueez-init/Aera`, branch `main`). Every model, field, constraint and index below was read from that file. Where this document and the Prisma file disagree, the Prisma file wins.
>
> Totals at this commit: **56 models, 43 enums**. Database: PostgreSQL (hosted on Supabase; Supabase is used as Postgres + private object storage only — authentication is Aera's own custom JWT system, not Supabase Auth).

## Global conventions (apply to almost every model)

- **IDs:** `id String @id @default(uuid()) @db.Uuid` on every model.
- **Tenancy:** almost every business model carries `companyId` and is scoped to one `Company`. Tenant isolation is enforced in the application layer (every query filters by `companyId`) **and** hardened in the schema: many models declare `@@unique([id, companyId])` so that child rows can be referenced through **composite foreign keys** `(childId, companyId) → (id, companyId)`. This makes it structurally impossible for a row in company A to point at a parent row in company B. (See `tenant-referential-integrity` tests.)
- **Money:** all money is `BigInt` in **minor units** (cents), with field names ending in `Minor` (e.g. `totalMinor`). Currency is a separate `String @db.Char(3)` ISO code. Quantities/prices-per-unit use `Decimal(10,2)` where fractional quantities are needed. Money is never stored as float.
- **Percentages:** stored as basis points in `Int` fields ending in `Bps` (e.g. `taxRateBps`); deposit PERCENT values are also basis points.
- **Timestamps:** `createdAt @default(now())`, `updatedAt @updatedAt` on most models.
- **Deletes:** there is **no general soft-delete**. Only `Customer` has a `deletedAt` field (plus an `ARCHIVED` status). Everything else is hard-deleted, and delete behaviour is defined per relation: tenant-owned children mostly `onDelete: Cascade` from `Company`; financially or legally significant parents use `Restrict` (e.g. a `Customer` with jobs cannot be deleted); optional actor references use `SetNull`.
- **Table names:** every model maps to a snake_case plural table via `@@map(...)`.
- **Numbering:** human-facing numbers (job numbers, request numbers, invoice numbers) are allocated per company through the `CompanyCounter` table — never global sequences.

---

## Domain 1 — Identity & tenancy

### User (`users`)
A person who can sign in. One `User` can belong to many companies with different roles.
Fields: `id`; `email String? @unique`; `phone String? @unique`; `passwordHash String?` (nullable — supports invited users who have not set a password yet); `firstName`, `lastName`; `avatarUrl String?`; `isActive Boolean @default(true)`; timestamps.
Relations: memberships, refresh sessions, password reset tokens, assigned jobs, working hours/time-off/skills (as technician), and many "actor" back-relations (status changes, notes, photos, payments, disputes resolved, AI conversations, etc.).

### Company (`companies`)
The tenant. Everything business-owned hangs off this row.
Key fields: `name`; `slug @unique`; `timezone @default("UTC")`; `travelBufferMinutes Int @default(0)`; `bookingMode BookingMode @default(DISPATCHER_CONFIRMS)`; `requireCompletionReview Boolean @default(false)`; `emergencyAuthorizationAllowed Boolean @default(false)`; `defaultDepositType DepositType @default(NONE)`; `defaultDepositValue BigInt @default(0)` (FIXED = minor units of `defaultCurrency`; PERCENT = basis points); `defaultCurrency Char(3) @default("USD")`; `phone?`; `taxId?`; `logoObjectKey?`; `headquartersAddress?`, `headquartersLatitude/Longitude Decimal(10,7)?`; `serviceRadiusKm Int?`; `onboardingStep Int @default(1)` — **deprecated** (onboarding is now all-or-nothing with atomic commit; kept for backward compatibility); `onboardingCompletedAt DateTime?`.

### CompanyMember (`company_members`)
Join table User ↔ Company with role and lifecycle.
Fields: `companyId`, `userId`; `role CompanyMemberRole` (`OWNER` / `DISPATCHER` / `TECHNICIAN`); `status CompanyMemberStatus @default(INVITED)` (`INVITED` / `ACTIVE` / `SUSPENDED`); `invitationTokenHash String? @unique`; `invitationTokenExpiresAt DateTime?`.
Rules: `@@unique([companyId, userId])` — a user has at most one membership per company. Index on `(companyId, role, status)`.

### RefreshSession (`refresh_sessions`)
Server-side record for rotating refresh tokens (custom JWT auth).
Fields: `companyId`, `userId`; `tokenHash @unique` (only the hash is stored); `expiresAt`; `revokedAt DateTime?`; `replacedBySessionId Uuid?` (rotation chain); `lastUsedAt DateTime?`.
Index: `(userId, revokedAt, expiresAt)`.

### PasswordResetToken (`password_reset_tokens`)
Single-use password-reset **codes**. Only an HMAC of the code is stored, never the code itself; a code dies when `failedAttempts` reaches the cap enforced in `auth/password-reset.service.ts`.
Fields: `userId`; `codeHash`; `expiresAt`; `usedAt DateTime?`; `failedAttempts Int @default(0)`. Indexes: `(userId, createdAt)`, `(expiresAt)`.

### CompanyCounter (`company_counters`)
Per-company sequential number allocator (job numbers, request numbers, …).
Fields: `companyId`; `kind String`; `lastValue Int @default(0)`. Rule: `@@unique([companyId, kind])`.

---

## Domain 2 — Company configuration & scheduling capacity

### CompanyService (`company_services`)
The company's catalogue of services (e.g. "AC repair"). This is a service list, **not** a priced flat-rate pricebook — there are no price fields on this model (see PLANNED pricebook in `phases.md`).
Fields: `companyId`; `serviceKey String?`; `name`; `normalizedName`; `iconKey`; `defaultDurationMinutes Int @default(60)`; `isCustom Boolean @default(false)`.
Rules: `@@unique([companyId, normalizedName])`; index `(companyId, createdAt)`. Referenced by `TechnicianSkill`.

### CompanyBusinessHours (`company_business_hours`)
One row per weekday per company. Fields: `companyId`; `weekday Int`; `open String`; `close String` (times stored as strings). Rule: `@@unique([companyId, weekday])`.

### CompanyServiceZone (`company_service_zones`)
Geographic service areas, sourced from a places provider.
Fields: `companyId`; `providerPlaceId`; `name`; `latitude/longitude Decimal(10,7)`; `isActive Boolean @default(true)`.
Rules: `@@unique([companyId, providerPlaceId])`; index `(companyId, isActive)`.

### TechnicianWorkingHours (`technician_working_hours`)
One row per weekday per technician. Fields: `companyId`, `technicianId`, `weekday Int`, `open String`, `close String`. Rule: `@@unique([companyId, technicianId, weekday])`.

### TechnicianTimeOff (`technician_time_off`)
Fields: `companyId`, `technicianId`; `startsAt`, `endsAt DateTime`; `reason String?`. Index: `(companyId, technicianId, startsAt, endsAt)`.

### TechnicianSkill (`technician_skills`)
Which technician can perform which `CompanyService`. Fields: `companyId`, `technicianId`, `serviceId`. Rules: `@@unique([companyId, technicianId, serviceId])`; index `(companyId, serviceId)`.

### AppointmentProposal (`appointment_proposals`)
A set of offered appointment windows for a request/job/quote, from which one window can be picked (used by the booking flow; see `BookingMode`).
Fields: `companyId`; optional `requestId`, `jobId`, `quoteId` (each a composite FK with `companyId`); `windows Json`; `pickedWindow Json?`; `status AppointmentProposalStatus @default(OPEN)` (`OPEN`/`PICKED`/`EXPIRED`/`CANCELLED`); `expiresAt`; `pickedAt?`; `pickedByUserId?` (SetNull on user delete).
Indexes: `(companyId, status, expiresAt)`, `(companyId, requestId)`.

### AppointmentHold (`appointment_holds`)
A temporary reservation of a technician/time window while booking is being confirmed.
Fields: `companyId`; optional `requestId`, `jobId`, `quoteId`, `technicianId`; `windowStart`, `windowEnd`; `expiresAt`; `status AppointmentHoldStatus @default(HELD)` (`HELD`/`CONFIRMED`/`RELEASED`/`EXPIRED`); `createdByUserId?`; `confirmedAt?`.
Indexes: `(companyId, status, windowStart, windowEnd)`, `(companyId, jobId)`.

---

## Domain 3 — Customers

### Customer (`customers`)
Fields: `companyId`; `firstName`, `lastName`; `email?`, `phone?`, `notes?`; `status CustomerStatus @default(ACTIVE)` (`ACTIVE`/`ARCHIVED`); `deletedAt DateTime?` — the only soft-delete timestamp in the schema.
Rules: `@@unique([id, companyId])` (enables composite FKs from children); indexes `(companyId, status)`, `(companyId, createdAt desc)`. Jobs and invoices reference customers with `onDelete: Restrict`.

### ServiceAddress (`service_addresses`)
A physical location where work is performed; a customer can have many.
Fields: `companyId`, `customerId`; `label`; `line1`, `line2?`, `city`, `region?`, `postalCode?`; `countryCode Char(2)`; `lat/lng Decimal?`.
Rules: `@@unique([id, companyId])`; index `(companyId, customerId)`.

---

## Domain 4 — Service requests (the front door)

### ServiceRequest (`service_requests`)
The service-request-first lifecycle entry point (ADR-011). A request exists **before** any job; quotes and jobs are created from it.
Fields: `companyId`, `customerId`, `serviceAddressId` (composite FKs); `requestNumber Int` (per-company, via CompanyCounter); `title`; `description`; `serviceCategory String`; `priority JobPriority @default(NORMAL)`; `status ServiceRequestStatus @default(SUBMITTED)` (`SUBMITTED`/`NEEDS_INFO`/`QUOTING`/`QUOTED`/`ACCEPTED`/`DECLINED`/`EXPIRED`/`CANCELLED`/`CLOSED`); `requiresInspection Boolean @default(false)`; `source ServiceRequestSource` (`PHONE`/`WALK_IN`/`WEB_PORTAL`/`STAFF_DIRECT`); `submissionKey String?` (client idempotency key); `preferredWindows Json?`; `equipmentInfo String?` — **free text only; there is no Equipment model** (see PLANNED in phases.md); `budgetMinMinor/budgetMaxMinor BigInt?`; `budgetCurrency Char(3)?`; `closedAt DateTime?`.
Rules: `@@unique([id, companyId])`; `@@unique([companyId, requestNumber])`; `@@unique([companyId, customerId, submissionKey])` — duplicate portal submissions collapse to one request; indexes `(companyId, status, createdAt desc)`, `(companyId, customerId)`.

### ServiceRequestEvent (`service_request_events`)
Append-only audit trail for a request. Fields: `companyId`, `requestId`; `actorUserId?`; `type ServiceRequestEventType` (`CREATED`/`STATUS_CHANGED`/`INSPECTION_MARKED`/`CLOSED`/`CANCELLED`/`REOPENED`); `fromStatus?`, `toStatus?`; `metadata Json?`. Index: `(companyId, requestId, createdAt desc)`.

### ServiceRequestUpload (`service_request_uploads`)
A presigned-upload slot for request media (uploaded by staff or via portal session) before it becomes an attachment.
Fields: `companyId`, `requestId`; `uploaderType ServiceRequestUploaderType` (`STAFF`/`PORTAL`); `uploaderUserId?`; `portalSessionId?`; `customerId?`; `objectKey @unique`; `mimeType`; `expiresAt`; `confirmedAt?`.
Indexes: `(companyId, requestId)`, `(expiresAt, confirmedAt)` (for sweeping unconfirmed uploads).

### ServiceRequestAttachment (`service_request_attachments`)
Confirmed media on a request. Fields: as upload, plus `sizeBytes BigInt`; `kind ServiceRequestAttachmentKind` (`PHOTO`/`VIDEO`/`DOCUMENT`); `caption?`.
Rule: `@@unique([companyId, objectKey])`; index `(companyId, requestId, createdAt desc)`.

### ServiceRequestMessage (`service_request_messages`)
Two-way conversation thread on a request (staff ↔ customer via portal).
Fields: `companyId`, `requestId`; `authorType ServiceRequestMessageAuthorType` (`STAFF`/`CUSTOMER`); `authorUserId?`; `portalSessionId?`; `customerId?`; `body`. Index: `(companyId, requestId, createdAt desc)`.

---

## Domain 5 — Jobs & field execution

### Job (`jobs`)
The operational unit of work. A job may be created directly by staff or converted from an approved quote / accepted request.
Fields: `companyId`, `customerId`, `serviceAddressId` (Restrict on delete); `serviceRequestId?` (composite FK, Restrict); `type JobType @default(OTHER)` (`DIAGNOSTIC`/`REPAIR`/`INSTALLATION`/`MAINTENANCE`/`OTHER`); `reviewState JobReviewState @default(NOT_REQUIRED)` (`NOT_REQUIRED`/`PENDING`/`APPROVED`/`CHANGES_REQUESTED`) with `reviewedBy?`, `reviewedAt?`, `reviewNote?` — completion review is a **field, not a job status** (ADR-017); `sourceQuoteId? @unique` — the quote this job was created from (a quote spawns at most one job this way); `assignedTechnicianId?` (SetNull); `jobNumber Int` (per company); `serviceType String`; `problemDescription`; `priority JobPriority @default(NORMAL)`; `status JobStatus @default(NEW)` (`NEW`/`QUOTING`/`SCHEDULED`/`EN_ROUTE`/`IN_PROGRESS`/`WAITING_PARTS`/`COMPLETED`/`CANCELLED`); `scheduledStart/scheduledEnd?`; `startedAt?`, `completedAt?`; `completionSummary?`; **handshake fields:** `handshakeVersion Int @default(0)`, `handshakeFailedAttempts Int @default(0)`, `handshakeLockedUntil DateTime?`, `handshakeVerifiedAt DateTime?`.
Rules: `@@unique([companyId, jobNumber])`; `@@unique([id, companyId])`; indexes `(companyId, status, scheduledStart)`, `(companyId, assignedTechnicianId, scheduledStart)`, `(companyId, customerId)`, `(companyId, serviceAddressId)`.

### JobStatusHistory (`job_status_history`)
Append-only record of every job status change. Fields: `companyId`, `jobId`, `actorUserId` (Restrict); `fromStatus JobStatus?`; `toStatus JobStatus`; `reason?`. Index: `(companyId, jobId, createdAt desc)`, `(companyId, actorUserId)`.

### JobNote (`job_notes`)
Fields: `companyId`, `jobId`, `authorUserId` (Restrict); `body`; `visibility JobNoteVisibility @default(INTERNAL)` (`INTERNAL`/`CUSTOMER`) — only `CUSTOMER` notes may ever be shown to the customer. Index: `(companyId, jobId, createdAt desc)`.

### JobPhoto (`job_photos`)
Evidence photos stored in private object storage. Fields: `companyId`, `jobId`, `uploadedBy` (Restrict); `objectKey`; `mimeType`; `sizeBytes BigInt`; `kind JobPhotoKind @default(OTHER)` (`BEFORE`/`AFTER`/`OTHER`); `caption?`. Index: `(companyId, jobId, createdAt desc)`.

### JobPart (`job_parts`)
Parts/materials logged on a job. Fields: `companyId`, `jobId`; `name`; `quantity Decimal(10,2)`; `unitPriceMinor BigInt`; `currency Char(3)`. Index: `(companyId, jobId, createdAt desc)`.

### JobFinding (`job_findings`)
Technician findings from an inspection/diagnostic. Fields: `companyId`, `jobId`, `authorUserId` (Restrict); `summary`; `recommendedWork?`; `equipmentInfo Json?` — **structured-but-freeform JSON, not an Equipment record**; `likelyParts Json?`; `estimatedLaborMinutes Int?`; `customerVisible Boolean @default(false)`. Index: `(companyId, jobId, createdAt desc)`.

### JobChangeRequest (`job_change_requests`)
Technician-requested scope change while on site, requiring authorization. Fields: `companyId`, `jobId`, `technicianId` (Restrict); `reason`; `description`; `estimatedPriceMinor BigInt`; `currency Char(3)`; `status JobChangeRequestStatus @default(OPEN)` (`OPEN`/`QUOTED`/`DECLINED`/`WITHDRAWN`); `evidencePhotoIds Json?`; `authorizationReason?`; `authorizedBy?` (SetNull); `authorizedAt?`. Index: `(companyId, jobId, status, createdAt desc)`.

### PresignedUpload (`presigned_uploads`)
Upload slots for job photos. Fields: `companyId`, `jobId`, `userId`; `objectKey @unique`; `mimeType`; `expiresAt`; `confirmedAt?`. Indexes: `(companyId, jobId, expiresAt)`, `(expiresAt)`.

### JobTrackingState (`job_tracking_states`)
Live technician location sharing for one job (one row per job). Fields: `companyId`; `jobId @unique`; `lastLat/lastLng Float`; `accuracy Float?`; `etaMinutes Int?`; `sharingActive Boolean @default(true)`; `consentAt DateTime?`. Rules: `@@unique([jobId, companyId])`; index `(companyId, updatedAt)`. Feature-flagged (`LIVE_TRACKING_ENABLED`).

---

## Domain 6 — Quotes

### Quote (`quotes`)
Fields: `companyId`, `customerId` (Restrict); optional `jobId` (SetNull), `serviceRequestId` (composite, Restrict), `basisJobId` (the job whose findings this quote is based on; composite, Restrict); `kind QuoteKind @default(GENERAL)` (`INSPECTION`/`REPAIR`/`INSTALLATION`/`CHANGE_ORDER`/`GENERAL`); revision chain: `supersedesQuoteId?`, `supersededByQuoteId?` (sent quotes are immutable — a change creates a revision, ADR-014); `status QuoteStatus @default(DRAFT)` (`DRAFT`/`SENT`/`APPROVED`/`DECLINED`/`EXPIRED`); `assumptions?`, `exclusions?`; money: `subtotalMinor`, `discountMinor @default(0)`, `taxMinor @default(0)`, `taxRateBps Int @default(0)`, `totalMinor`, `currency Char(3)`; `expiresAt?`, `sentAt?`, `approvedAt?`, `declinedAt?`; deposit: `depositType @default(NONE)`, `depositValue BigInt @default(0)`, `depositMinor BigInt?` (computed when the quote is sent; frozen into `QuoteAcceptance` on approval); `shareToken String? @unique` — **deprecated (ADR-020)**, public quote sharing moved to portal sessions; kept for historical rows only.
Rules: `@@unique([id, companyId])`; indexes `(companyId, status, createdAt desc)`, `(companyId, customerId, createdAt desc)`, `(companyId, jobId)`, `(companyId, serviceRequestId)`.

### QuoteItem (`quote_items`)
Fields: `companyId`, `quoteId`; `description`; `quantity Decimal(10,2)`; `unitPriceMinor BigInt`; `totalMinor BigInt`; `sortOrder Int`. Index: `(companyId, quoteId, sortOrder)`.

### QuoteAcceptance (`quote_acceptances`)
The frozen legal record of what the customer accepted. One per quote (`quoteId @unique`).
Fields: `quoteId`, `companyId`; `acceptedByType QuoteAcceptanceActorType` (`STAFF`/`PORTAL`); `actorUserId?`; `portalSessionId?`; frozen money snapshot: `subtotalMinor`, `discountMinor`, `taxMinor`, `totalMinor`, `currency`, `depositMinor @default(0)`; `itemsSnapshot Json`; `termsSnapshot Json`; `userAgentHash?`; `acceptedAt`.
Rule: `@@unique([quoteId, companyId])`; index `(companyId, acceptedAt)`.

### QuoteApprovalEvent (`quote_approval_events`)
Append-only approval/decline audit. Fields: `companyId`, `quoteId`; `actorUserId?` (SetNull); `action QuoteApprovalAction` (`APPROVED`/`DECLINED`); `source String`; `reason?`. Index: `(companyId, quoteId, createdAt desc)`.

---

## Domain 7 — Invoices & payments

### Invoice (`invoices`)
Fields: `companyId`, `customerId` (Restrict); optional `jobId`, `quoteId` (both SetNull), `serviceRequestId` (composite, SetNull); `createdBy?` (SetNull); `invoiceNumber String`; `kind InvoiceKind @default(STANDARD)` (`STANDARD`/`DEPOSIT` — deposit invoices are separate documents, ADR-015); `status InvoiceStatus @default(DRAFT)` (`DRAFT`/`ISSUED`/`PARTIALLY_PAID`/`PAID`/`VOID`/`OVERDUE`); money: `subtotalMinor`, `discountMinor @default(0)`, `taxMinor @default(0)`, `totalMinor`, `amountPaidMinor @default(0)`, `balanceDueMinor`, `currency Char(3)`; `dueAt?`, `issuedAt?`, `paidAt?`.
Rules: `@@unique([id, companyId])`; `@@unique([companyId, invoiceNumber])`; **`@@unique([companyId, jobId])` — one invoice per job** (for rows with a job; deposit invoices are the deliberate separate-kind exception in design, see ADR-015); indexes `(companyId, status, dueAt)`, `(companyId, jobId)`, `(companyId, serviceRequestId)`, `(companyId, createdBy)`.

### InvoiceItem (`invoice_items`)
Fields: `companyId`, `invoiceId`; `description`; `quantity Decimal(10,2)`; `unitPriceMinor`; `totalMinor`; `sortOrder`; `sourceType InvoiceItemSourceType?` (`QUOTE_ITEM`/`JOB_PART`/`AUTHORIZATION`/`MANUAL`) with `sourceId String?` — lines retain their approved-scope source (ADR-019). Index: `(companyId, invoiceId, sortOrder)`.

### PaymentOperation (`payment_operations`) — the idempotency choke point
Every payment attempt (staff-recorded, portal, or webhook) goes through a PaymentOperation **before** a ledger `Payment` exists.
Fields: `companyId`, `invoiceId`; `userId?` (SetNull); `amountMinor`; `currency`; `method PaymentMethod` (`CASH`/`CARD`/`BANK_TRANSFER`/`OTHER`); `provider String`; `source PaymentOperationSource @default(STAFF)` (`STAFF`/`PORTAL`/`WEBHOOK`); `reference?`; `idempotencyKey`; `status PaymentOperationStatus @default(PENDING)` (`PENDING`/`PROCESSING`/`PROVIDER_ACCEPTED`/`COMPLETED`/`FAILED`); `providerPaymentId?`; `ledgerPaymentId?` (the `Payment` row created on completion); `errorMessage?`; `retryCount @default(0)`; `nextRetryAt?`; `completedAt?`.
Rules: **`@@unique([companyId, idempotencyKey])` — this is where payment idempotency is enforced** (not on `Payment`); indexes `(companyId, invoiceId, status)`, `(status, createdAt)`, `(status, nextRetryAt)`.

### Payment (`payments`) — the ledger
Fields: `companyId`, `invoiceId`; `createdBy?` (SetNull); `amountMinor`; `currency`; `method PaymentMethod`; `provider?`; `providerPaymentId?`; `reference?`; `idempotencyKey` (kept for traceability; uniqueness is enforced by PaymentOperation, per the schema comment); `receivedAt @default(now())`.
Rules: `@@unique([id, companyId])`; indexes `(companyId, invoiceId, receivedAt desc)`, `(companyId, createdBy)`.

### PaymentSession (`payment_sessions`) — online checkout
A hosted-checkout session for an invoice, created through the `PaymentProvider` port.
Fields: `companyId`, `invoiceId`; `provider String`; `providerSessionId @unique`; `amountMinor`; `currency`; `status PaymentSessionStatus @default(OPEN)` (`OPEN`/`COMPLETED`/`EXPIRED`/`FAILED`); `expiresAt`; `idempotencyKey`; `portalSessionId?`; `checkoutUrl?`.
Rules: `@@unique([companyId, idempotencyKey])`; indexes `(companyId, invoiceId, status)`, `(status, expiresAt)`.
**Reality note:** at this commit the only provider adapter implemented is the **sandbox provider** (`backend/src/modules/payments/sandbox.provider.ts`), selected only when `PAYMENT_PROVIDER=sandbox`; it is documented in code as development/test only. A real PSP adapter is an open owner decision (D-1) behind the same port. Online payments are additionally gated by the `ONLINE_PAYMENTS_ENABLED` feature flag. Do not describe card checkout as live in production.

### ProviderWebhookEvent (`provider_webhook_events`)
Inbound provider webhooks, deduplicated. Fields: `companyId?` (SetNull — may be unresolved at receipt); `provider`; `eventId`; `type`; `payloadHash`; `payload Json?`; `receivedAt`; `processedAt?`; `outcome?`; `attempts @default(0)`.
Rule: `@@unique([provider, eventId])` — the same webhook can never be processed twice. Index: `(provider, receivedAt)`.

### Refund (`refunds`)
Fields: `companyId`; `paymentId` (composite FK to Payment, Restrict); `invoiceId?`; `amountMinor`; `reason`; `providerRefundId?`; `status RefundStatus @default(PENDING)` (`PENDING`/`COMPLETED`/`FAILED`); `createdBy?` (SetNull). Index: `(companyId, paymentId, createdAt desc)`. The provider port requires honoring the refund row id as the provider idempotency key, so a retry cannot execute a refund twice.

### InvoiceCreditApplication (`invoice_credit_applications`)
Applies credit from one invoice (typically an overpaid deposit invoice) to another. Fields: `companyId`; `sourceInvoiceId`, `targetInvoiceId` (composite FKs, Restrict); `amountMinor`.
Rule: `@@unique([sourceInvoiceId, targetInvoiceId])`; indexes on both directions.

### InvoiceDispute (`invoice_disputes`)
Customer-raised dispute on an invoice. Fields: `companyId`, `invoiceId`, `customerId` (Restrict); `reason InvoiceDisputeReason` (`INCORRECT_AMOUNT`/`DUPLICATE_CHARGE`/`SERVICE_NOT_RENDERED`/`GOODS_NOT_RECEIVED`/`OTHER`); `message`; `status InvoiceDisputeStatus @default(OPEN)` (`OPEN`/`UNDER_REVIEW`/`RESOLVED`); `resolution InvoiceDisputeResolution?` (`UPHELD`/`ADJUSTED`/`REFUNDED`); `resolutionNote?`; `resolvedBy?` (SetNull); `resolvedAt?`.
Rules: `@@unique([id, companyId])`; indexes `(companyId, status, createdAt desc)`, `(companyId, invoiceId)`.

### InvoiceDisputeEvent (`invoice_dispute_events`)
Append-only dispute audit. Fields: `companyId`, `disputeId`; `actorUserId?` (SetNull); `type String`; `fromStatus?`, `toStatus?`; `note?`. Index: `(companyId, disputeId, createdAt)`.

### InvoiceReminderClaim (`invoice_reminder_claims`)
Claim rows that make scheduled invoice reminders run at most once per window. Fields: `companyId`, `invoiceId`, `windowStart`. Rule: `@@unique([companyId, invoiceId, windowStart])`.

---

## Domain 8 — Customer portal & reviews

### PortalAccessGrant (`portal_access_grants`) — the current portal mechanism (ADR-020)
A scoped, expiring grant of portal access issued to a customer. Only the **hash** of the link token is stored.
Fields: `companyId`, `customerId`; `jobId?`; `scope PortalGrantScope @default(JOB)` (`JOB` = one job only / `WORKSPACE` = the customer's workspace with the company); `issuedBy?` (SetNull); `linkTokenHash @unique`; `linkExpiresAt`; `linkConsumedAt?`; `status PortalGrantStatus @default(ACTIVE)` (`ACTIVE`/`DEACTIVATED`); `deactivatedAt?`; `deactivatedReason PortalDeactivationReason?` (`AUTO_COMPLETED`/`AUTO_CANCELLED`/`AUTO_MAX_AGE`/`AUTO_LINK_UNUSED`/`MANUAL`/`REISSUED`); `deactivatedBy?`.
Rules: `@@unique([id, companyId])`; indexes `(companyId, jobId, status)`, `(companyId, customerId, scope, status)`, `(status, linkExpiresAt)`.

### PortalDeliveryToken (`portal_delivery_tokens`)
Phase 8.1: single-use link tokens minted at outbox send time. The outbox row stores only the grant reference; the plaintext token exists solely in the sending worker's memory during the send.
Fields: `grantId`; `tokenHash @unique`; `expiresAt`; `consumedAt?`. Index: `(grantId)`.

### PortalSession (`portal_sessions`)
The session created when a customer consumes a grant link. Fields: `grantId`, `companyId`, `customerId` (composite FKs); `jobId?`; `scope @default(JOB)`; `sessionTokenHash @unique`; `userAgentHash?`; `lastSeenAt`; `expiresAt`; `revokedAt?`.
Rules: `@@unique([id, companyId])`; index `(grantId, revokedAt)`. Portal sessions are what quote acceptances, request messages/uploads and payment sessions attach to when the actor is a customer.

### PortalAuditEvent (`portal_audit_events`)
Audit of portal activity. Fields: `companyId`; `jobId?`, `customerId?`, `grantId?`, `actorUserId?`; `action String`; `resourceType?`, `resourceId?`; `metadata Json?`. Indexes: `(companyId, jobId, createdAt desc)`, `(companyId, customerId, createdAt desc)`, `(companyId, resourceType, resourceId)`.

### CustomerPortalToken (`customer_portal_tokens`) — DEPRECATED (ADR-020)
Legacy 30-day portal tokens, superseded by grants + sessions. Retained so historical rows and any legacy reader keep working; **do not add new reads or writes**.
Fields: `companyId`, `customerId`; `createdBy?` (SetNull); `token @unique`; `expiresAt`; `revokedAt?`. Index: `(companyId, customerId, revokedAt, expiresAt)`.

### CustomerReview (`customer_reviews`)
Fields: `companyId`, `customerId`, `jobId`; `rating Int`; `comment?`. Rule: `@@unique([companyId, jobId])` — one review per job. Index: `(companyId, customerId, createdAt desc)`.

---

## Domain 9 — Notifications

### Notification (`notifications`) — in-app
Fields: `companyId`; `recipientUserId`; `type NotificationType` (22 values: job scheduled/rescheduled/assigned, quote sent/approved/declined, invoice issued, invoice payment reminder, request submitted/info-provided/status-changed, job change-request submitted, job review changes requested, invoice dispute opened/resolved, …); `payload Json`; `readAt?`.
Indexes: `(recipientUserId, readAt, createdAt desc)`, `(companyId, createdAt desc)`.
Note (from schema comment): `INVOICE_PAYMENT_REMINDER` exists in the enum but **no emitter exists yet** — scheduled invoice reminders are a later slice; `email-templates.ts` has a safe fallback for types without a template.

### DeviceToken (`device_tokens`)
Push targets. Fields: `companyId`, `userId`; `token @unique`; `platform DeviceTokenPlatform` (`ANDROID`/`IOS`/`WEB`); `lastSeenAt`. Indexes: `(userId)`, `(companyId)`.

### NotificationOutbox (`notification_outbox`)
Durable outbox for outbound messages across channels. Fields: `companyId`; `recipientUserId?` (SetNull); `channel NotificationOutboxChannel` (`IN_APP`/`EMAIL`/`SMS`/`PUSH`); `template String`; `payload Json`; `dedupeKey @unique` — the same logical message is never queued twice; `status NotificationOutboxStatus @default(QUEUED)` (`QUEUED`/`PROVIDER_ACCEPTED`/`DELIVERED`/`FAILED`/`DEAD`); `attempts @default(0)`; `nextAttemptAt`; `providerMessageId?`; `lastError?`.
Indexes: `(companyId, status, nextAttemptAt)`, `(companyId, recipientUserId, createdAt desc)`. Gated by `NOTIFICATION_OUTBOX_ENABLED`.

---

## Domain 10 — AI assistant (PARKED — see context.md)

### AiConversation (`ai_conversations`)
Fields: `companyId`, `userId`; `title?`. Rules: `@@unique([id, companyId])`; index `(companyId, userId, updatedAt desc)`.

### AiMessage (`ai_messages`)
Fields: `companyId`, `conversationId` (composite FK); `role AiMessageRole` (`USER`/`ASSISTANT`/`TOOL`); `content`; `metadata Json?`. Index: `(companyId, conversationId, createdAt)`.
Status: the models and backend module exist and are tested, but the in-app Gemini assistant is **parked/off** as a product decision — it is not V1 scope. Do not document it as a live V1 feature.

---

## Full enum list (43)

`CompanyMemberRole`, `CompanyMemberStatus`, `CustomerStatus`, `JobPriority`, `JobStatus`, `JobType`, `BookingMode`, `AppointmentProposalStatus`, `AppointmentHoldStatus`, `ServiceRequestStatus`, `ServiceRequestSource`, `ServiceRequestEventType`, `ServiceRequestUploaderType`, `ServiceRequestAttachmentKind`, `ServiceRequestMessageAuthorType`, `JobNoteVisibility`, `JobPhotoKind`, `JobReviewState`, `JobChangeRequestStatus`, `InvoiceItemSourceType`, `QuoteStatus`, `QuoteKind`, `QuoteApprovalAction`, `QuoteAcceptanceActorType`, `InvoiceStatus`, `InvoiceKind`, `DepositType`, `InvoiceDisputeReason`, `InvoiceDisputeStatus`, `InvoiceDisputeResolution`, `PaymentMethod`, `PaymentOperationSource`, `PaymentOperationStatus`, `PaymentSessionStatus`, `RefundStatus`, `NotificationType`, `PortalGrantStatus`, `PortalGrantScope`, `PortalDeactivationReason`, `DeviceTokenPlatform`, `NotificationOutboxChannel`, `NotificationOutboxStatus`, `AiMessageRole`.

## What is NOT in the schema (do not invent it)

- **No `Equipment` model.** Equipment exists only as `ServiceRequest.equipmentInfo` (free-text String) and `JobFinding.equipmentInfo` (freeform Json). Equipment records are PLANNED V1.
- **No `ServiceAgreement` / maintenance-agreement model.** PLANNED V1.
- **No accounting-integration models** (no QuickBooks/Xero connection, mapping or sync tables). PLANNED V1.
- **No pricebook model with prices.** `CompanyService` has durations but no prices. Starter pricebook is PLANNED V1.
- **No `ActivityEvent` model** (an older ERD draft showed one). Audit lives in `JobStatusHistory`, `ServiceRequestEvent`, `QuoteApprovalEvent`, `InvoiceDisputeEvent`, `PortalAuditEvent` and `PaymentOperation`.
- **No subscription/billing models** for Aera's own SaaS pricing — Aera does not yet bill its own customers in-app.
