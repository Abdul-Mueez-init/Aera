# Aera — Product Requirements Document (PRD)

> Requirements **as built** were derived from the code at commit `6c35294` (routes, services, policies, Prisma schema, feature flags). Anything not in the code is listed under **PLANNED V1** and must not be treated as existing. Verification flags: **[V]** = verified by reading the enforcing code; **[F]** = present behind a feature flag (flag name given); **[U]** = could not be fully verified from code in this pass — flagged in `CHANGES.md`.

## 1. Product summary

Multi-tenant field-service OS for small HVAC-first service businesses (see `context.md` for ICP and positioning). Flutter staff app + customer portal web, backed by one Express/TypeScript REST API (`/api/v1`) and PostgreSQL. Roles: `OWNER`, `DISPATCHER`, `TECHNICIAN` (staff, via company membership) and **portal customers** (no account — grant/session based).

## 2. Functional requirements — AS BUILT

### 2.1 Identity, companies & team
- Register / login with email or phone + password (hashed; never plaintext). **[V]**
- Access JWT + **rotating refresh sessions** stored server-side as hashes, revocable; logout revokes. **[V]**
- Password reset via single-use codes (HMAC-hashed, attempt-capped). **[V]**
- Company creation and **atomic all-or-nothing onboarding** (company + services + hours + zones commit together). **[V]**
- Team invitations: hashed invitation tokens with expiry; membership lifecycle `INVITED → ACTIVE / SUSPENDED`; one membership per user per company. **[V]**
- Company settings: timezone, booking mode, travel buffer, service radius + HQ location, default deposit policy, completion-review requirement, emergency-authorization allowance, default currency. **[V]**
- Service catalogue (`CompanyService` with default durations), business hours, service zones (places-provider backed), technician working hours, time off, and skills. **[V]**

### 2.2 Customers & addresses
- Customer CRUD with archive status and soft delete (`deletedAt`); multiple service addresses per customer with geocoordinates. **[V]**
- Customer history is reachable through their requests, jobs, quotes, invoices and reviews. **[V]**

### 2.3 Service requests (front door)
- Create requests from four sources: `PHONE`, `WALK_IN`, `WEB_PORTAL`, `STAFF_DIRECT`. **[V]**
- Full state machine: `SUBMITTED → NEEDS_INFO → QUOTING → QUOTED → ACCEPTED / DECLINED / EXPIRED → CANCELLED / CLOSED`, with reopen; every transition logged in `ServiceRequestEvent`. **[V]**
- `requiresInspection` flag drives the inspection-first path. **[V]**
- Portal submissions are idempotent via `submissionKey` (unique per company+customer+key). **[V]**
- Two-way messaging thread (staff ↔ customer) and media attachments (photo/video/document) with presigned uploads, confirmation and malware scanning in the requests module. **[V]**
- Preferred appointment windows and budget range (minor units) can be captured on the request. **[V]**
- Whole subsystem is flag-gated: `REQUESTS_ENABLED`; portal requests additionally `PORTAL_REQUESTS_ENABLED`. **[F]**

### 2.4 Scheduling & booking
- Availability engine combining business hours, technician hours/time-off/skills, existing jobs and holds, travel buffer and service zones. **[V]**
- Two company booking modes: `DISPATCHER_CONFIRMS` and `SELF_SERVE_WINDOWS`. **[V]**
- Appointment proposals (window sets with expiry) → customer/staff pick → appointment holds (HELD/CONFIRMED/RELEASED/EXPIRED) → confirmed job slot. **[V]**
- Booking subsystem flag-gated: `BOOKING_ENABLED`. **[F]**

### 2.5 Jobs & technician execution
- Job CRUD: type (`DIAGNOSTIC/REPAIR/INSTALLATION/MAINTENANCE/OTHER`), priority (incl. `URGENT`), per-company job numbers, customer + address, assignment, schedule windows. **[V]**
- Status machine `NEW → QUOTING → SCHEDULED → EN_ROUTE → IN_PROGRESS → WAITING_PARTS → COMPLETED / CANCELLED` with full `JobStatusHistory` (actor, from/to, reason). **[V]**
- Notes with visibility (`INTERNAL` never leaves the company; `CUSTOMER` notes may be shown in portal). **[V]**
- Photos (BEFORE/AFTER/OTHER) via presigned upload + server-side verification; parts logging with priced lines; findings (summary, recommended work, likely parts, estimated labour, customer-visible flag). **[V]**
- Change requests: technician proposes extra work with an estimated price; an authorized user approves/declines; emergency authorization is a company setting. **[V]**
- **Customer handshake:** job start/completion verified with a derived 6-digit customer code (never stored), attempt counting + lockout. **[V]**
- **Completion review:** companies can require review; review state is on the job (`PENDING/APPROVED/CHANGES_REQUESTED`) with reviewer + note. Flag: `COMPLETION_REVIEW_ENABLED`. **[V][F]**
- Completing a job can generate a draft invoice from the approved quote or logged parts. **[V]**
- Live technician location tracking with customer visibility and consent timestamp. Flag: `LIVE_TRACKING_ENABLED`. **[V][F]**

### 2.6 Quotes
- Quotes from a request, from a job's findings (`basisJobId`), standalone, or as change orders; kinds: `INSPECTION/REPAIR/INSTALLATION/CHANGE_ORDER/GENERAL`. **[V]**
- Line items, discount, tax (rate in basis points), deposit terms (FIXED/PERCENT) computed at send time. **[V]**
- Lifecycle `DRAFT → SENT → APPROVED / DECLINED / EXPIRED`; **sent quotes are immutable** — changes create a revision chain (`supersedes/supersededBy`). **[V]**
- Approval by staff or by the customer in the portal; approval writes a frozen `QuoteAcceptance` (money + items + terms snapshots, actor, user-agent hash) and an append-only `QuoteApprovalEvent` log. **[V]**
- An approved quote can spawn its job (`Job.sourceQuoteId`, unique). Quote-before-job enforcement is a flag: `QUOTE_BEFORE_JOB_ENABLED`. **[V][F]**

### 2.7 Invoices & payments
- Invoices: line items that retain their scope source (`QUOTE_ITEM/JOB_PART/AUTHORIZATION/MANUAL`), statuses `DRAFT/ISSUED/PARTIALLY_PAID/PAID/VOID/OVERDUE`, per-company invoice numbers, **one invoice per job** (unique constraint). **[V]**
- Deposit invoices as a separate kind; credits applied between invoices. Flags: `DEPOSITS_ENABLED`, `INVOICE_FROM_SCOPE_ENABLED`. **[V][F]**
- **Payment recording (staff):** cash/card/bank-transfer/other, always through `PaymentOperation` with an idempotency key — a retried submission can never double-post. **[V]**
- **Online checkout (portal):** checkout sessions + signed webhooks + refunds exist behind the `PaymentProvider` port — **but the only adapter in code is the sandbox provider (dev/test)** and the subsystem is flag-gated (`ONLINE_PAYMENTS_ENABLED`, `PAYMENT_OPERATIONS_ENABLED`). A real gateway is NOT integrated. **[V][F]**
- Refunds with status lifecycle and provider idempotency; invoice disputes opened by customers with reason codes, staff resolution (`UPHELD/ADJUSTED/REFUNDED`) and a full event log. **[V]**
- Invoice reminders: claim-based once-per-window scheduling exists; the `INVOICE_PAYMENT_REMINDER` notification type has **no emitter yet** (schema comment) — do not claim automated reminders are live. Flag: `INVOICE_REMINDERS_ENABLED`. **[V][F]**

### 2.8 Customer portal
- Grant links (hashed tokens, expiry, single consumption) → portal sessions (hashed, revocable, expiring), scoped `JOB` or `WORKSPACE`. **[V]**
- JOB scope is pinned to exactly one job and its related request/quotes/invoices (enforced in `portal.access.ts`); WORKSPACE scope sees the customer's whole relationship with that company (flag: `WORKSPACE_PORTAL_ENABLED`). **[V][F]**
- In the portal a customer can: view their request/job status; exchange messages; upload attachments; view and accept/decline quotes; view invoices; start checkout (sandbox provider only — see 2.7); open disputes; leave one review per completed job; see live technician tracking when enabled and consented. **[V]**
- Grants auto-deactivate on completion/cancellation/max-age/unused/reissue; all portal activity is audit-logged. **[V]**
- Legacy 30-day portal tokens are deprecated (ADR-020) — no new functionality may use them. **[V]**

### 2.9 Notifications
- In-app notifications for staff (22 event types: scheduling, assignment, quote, invoice, request, dispute, review events). **[V]**
- Durable outbox for EMAIL (Resend), SMS (TextBee) and PUSH (FCM) with dedupe keys, retries and DEAD state; device-token registration. Flag: `NOTIFICATION_OUTBOX_ENABLED`. **[V][F]**
- Portal grant delivery rides the outbox with send-time single-use delivery tokens. **[V]**

### 2.10 Dashboard
- Owner summary (jobs by status, request pipeline counts, outstanding balances, revenue this month by currency), today's jobs, and alerts — computed server-side from live data. **[V]**
- Note: this is **not** the locked "5-number owner report" (revenue per tech, callback rate, agreement renewals due, average ticket, unsold quotes waiting) — that report is PLANNED V1 (§4).

### 2.11 AI assistant — PARKED
- Gemini conversations with company-scoped typed tools exist in code and tests (ADR-010: tool caller, never an authority). **Product status: PARKED.** Not a V1 requirement; do not extend, demo or sell it as part of V1. **[V]**

## 3. Access matrix (who can do what)

Enforcement layers: route-level `requireRole` in `backend/src/common/auth/auth.middleware.ts`, then object-level policy checks in services (e.g. `job.policy.ts`, `request.policy.ts`, `portal.access.ts`). The dominant route pattern in code is `managerRoles` = OWNER + DISPATCHER (45 usages across staff route files); OWNER-only routes exist for the most sensitive company operations (8 usages). Where a cell below could not be verified route-by-route, it is marked **[U]**.

| Capability | OWNER | DISPATCHER | TECHNICIAN | Portal customer |
|---|---|---|---|---|
| Company settings, deposit/booking policy | ✅ | ❌ (OWNER-only routes) **[V]** | ❌ | ❌ |
| Invite / suspend team members | ✅ | ❌ **[U]** — member admin sits in company routes behind manager/owner checks; exact split per endpoint not re-verified line-by-line | ❌ | ❌ |
| Customers & addresses CRUD | ✅ | ✅ (managerRoles) **[V]** | ❌ **[U]** | ❌ (sees only own record via portal) |
| Service requests: create/triage/close | ✅ | ✅ (15 requireRole in request routes) **[V]** | ❌ **[U]** | Own requests only: submit (flagged), message, upload **[V]** |
| Scheduling, proposals, holds, assignment | ✅ | ✅ **[V]** | ❌ (sees own assignments) | Picks from offered windows in SELF_SERVE mode **[V]** |
| Jobs: create/edit/cancel | ✅ | ✅ **[V]** | ❌ | ❌ |
| Jobs: view | All company jobs | All company jobs | **Only jobs assigned to them** — enforced in `job.policy.ts` ("Technician is not assigned to this job") **[V]** | Own job (JOB scope) **[V]** |
| Jobs: execute (status, notes, photos, parts, findings, change requests) | ✅ | ✅ **[U]** for field-execution endpoints | ✅ — assigned jobs only **[V]** | ❌ |
| Handshake verification | n/a (customer gives code) | n/a | ✅ assigned tech starts/verifies **[V]** | Provides the 6-digit code **[V]** |
| Quotes: create/send/revise | ✅ | ✅ (managerRoles) **[V]** | ❌ | ❌ |
| Quotes: approve/decline | ✅ (staff acceptance) | ✅ **[U]** | ❌ | ✅ — own quotes, writes QuoteAcceptance **[V]** |
| Invoices: create/issue/void | ✅ | ✅ (15 requireRole in invoice routes) **[V]** | ❌ | ❌ |
| Payments: record (staff channel) | ✅ | ✅ **[V]** | ❌ | ❌ |
| Payments: checkout (portal) | ❌ | ❌ | ❌ | ✅ — own invoices; sandbox provider only today **[V]** |
| Refunds / dispute resolution | ✅ | ✅ **[U]** | ❌ | Opens disputes only **[V]** |
| Reviews | reads | reads **[U]** | ❌ | ✅ — one per own completed job **[V]** |
| Dashboard / reports | ✅ | ✅ (dashboardRoles) **[V]** | ❌ | ❌ |
| AI assistant (PARKED) | flag/role-gated in code (2 requireRole in ai routes) **[V]** | same | ❌ **[U]** | ❌ |
| Any other company's data | ❌ — tenant isolation + composite FKs **[V]** | ❌ | ❌ | ❌ — session pinned to one customer + scope **[V]** |

**Hard cannots (all roles):** no one can read or mutate another company's rows; a technician cannot open an unassigned job; a portal session cannot escape its grant scope; nobody authenticates to the portal with a password (there are no customer accounts); the legacy portal token path must not be used for new features.

## 4. PLANNED V1 requirements (locked — NOT built; do not document as existing)

1. **Equipment records** — a real unit-at-address record (make/model/serial/install date/age, nameplate photo), created/linked on jobs, replacing today's free-text `equipmentInfo`. Acceptance: a tech can attach a unit to an address in the field; the office can list units per customer/address.
2. **Service Agreements** — agreement attached to a customer/unit: visits owed vs done, billing terms, renewal date + nudge; included on the base plan, never gated.
3. **Accounting sync (QuickBooks Online + Xero)** — one shared sync layer, two OAuth connectors; syncs **customers, invoices, payments only**; external-ID mapping; idempotent, re-runnable sync; plain-words connect flow. Never an accounting/payroll/tax engine.
4. **Offline-first technician job completion** — a tech completes a full job in airplane mode (status, notes, photos, parts, handshake step as designed, completion summary) with an on-device outbox, client idempotency keys and clean sync-on-reconnect; server stays authoritative.
5. **5-number owner report** — revenue per tech, callback rate, agreement renewals due, average ticket, unsold quotes waiting; pre-built, no report builder.
6. **Starter HVAC pricebook** — pre-loaded common repairs/tune-ups/diagnostic fee with prices the owner edits; good/better/best options on quotes.
7. **Unsold-quote follow-up queue** — approved-but-unsold and sent-but-unanswered quotes surface in a follow-up queue for the office.
8. **UX clean-up pass** — technician job screen, owner home, same-day dispatch board, accounting connect flow, portal polish. Not a redesign (see `design.md`).

## 5. Explicit non-requirements (never build)

Payroll engine; native accounting/tax engine; warehouse/multi-location inventory; commercial project management/WIP/progress billing; fleet GPS/dashcams; marketing suite; custom report builder; multi-trade pricebooks in V1; open API/marketplace. (In-app AI assistant and V2 voice-agent integration are excluded from V1 by parking/sequencing decisions, not by the never-build list.)

## 6. Success criteria (from the locked gap plan)

- Signup → first completed real job in under 48 hours (done-for-you onboarding).
- A tech completes a full job in airplane mode with zero data loss (offline test).
- 100% of agreement customers have visits-owed tracked (once agreements ship).
- Every pilot shop can state its total monthly cost in one number (business rule, Phase 2 in `phases.md`).
