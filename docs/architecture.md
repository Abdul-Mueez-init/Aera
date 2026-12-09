# Aera — Architecture

> Describes the system **as built** at commit `6c35294`, read from the repo (backend `src/`, Flutter `lib/`, `docs/architecture.md` at HEAD including its ADR list). Planned items are marked PLANNED and live in `phases.md`.

## 1. System at a glance

Aera is a **modular monolith**: one Flutter app (staff-facing, mobile-first), one customer-facing portal web surface served by the same backend, one Express 5 / TypeScript REST API, one PostgreSQL database (Prisma), and private object storage for photos/media. There are no microservices.

```text
┌─────────────────────────┐        ┌──────────────────────────┐
│ Flutter app (staff)     │        │ Customer portal (web)    │
│ Riverpod + go_router    │        │ served via /api/v1/portal│
│ Android / iOS / web     │        │ grant link → session     │
└───────────┬─────────────┘        └────────────┬─────────────┘
            │  HTTPS, Bearer JWT                │ HTTPS, portal session token
            ▼                                   ▼
┌───────────────────────────────────────────────────────────────┐
│ Express 5 API  (/api/v1)  — modular monolith                  │
│ auth · companies · customers · requests · jobs · scheduling   │
│ quotes · invoices · payments · portal · notifications · ai    │
│ dashboard · tracking                                          │
└───────┬───────────────┬──────────────────┬────────────────────┘
        │ Prisma (pg     │ Supabase Storage │ Outbox workers:
        │ driver adapter)│ (private bucket) │ email/SMS/push
        ▼                ▼                  ▼
┌──────────────┐  ┌─────────────┐   Resend (email) · TextBee (SMS)
│ PostgreSQL   │  │ Job/request │   FCM (push) · Sentry (errors)
│ (Supabase-   │  │ media       │   Google Gemini (AI — PARKED)
│  hosted)     │  └─────────────┘   OpenStreetMap geo (osm-geo)
└──────────────┘                    Payment provider port →
                                    sandbox adapter only (see §7)
```

## 2. System boundaries

| Boundary | What it is | Trust rule |
|---|---|---|
| Flutter staff app | The product for owners, dispatchers, technicians. Holds no business authority — it renders server state and submits commands. | Access JWT in the platform keystore (`flutter_secure_storage`); session kept server-side as rotating refresh sessions. |
| Customer portal | Web surface for end customers of a shop: view job/request, approve quotes, pay, message, dispute, review. | **No customer accounts.** Access is a scoped, expiring `PortalAccessGrant` link (hashed token) exchanged for a `PortalSession`. See §6. |
| Backend API | The only authority for business rules, authorization, money and state transitions (ADR-006). | Every route behind auth middleware + role checks except webhooks (signature-verified) and portal routes (session-verified). |
| PostgreSQL | System of record (Supabase-hosted, accessed via Prisma with the `pg` driver adapter). | Tenant isolation in app queries + composite tenant FKs in schema. Supabase RLS is **not** the enforcement layer (see `docs/supabase_rls_decision.md` at HEAD). |
| Object storage | Supabase Storage, private bucket: job photos, request attachments. | Access only via presigned uploads + server-side verification; no public URLs. |
| External services | Resend (email), TextBee (SMS), FCM (push), Sentry (error reporting), OpenStreetMap-based geocoding (`osm-geo.service`), Google Gemini (AI assistant — PARKED), payment provider port (sandbox adapter only today). | All behind ports/adapters in code (`*.port.ts` / `*.adapter.ts`) so a provider can be swapped without touching domain services. |

## 3. Technology decisions (as coded)

- **Flutter** with Riverpod state management and `go_router` navigation; feature-first folder layout (see §9).
- **Express 5 + TypeScript (strict)** REST API under `/api/v1`; Zod validation at boundaries; centralized error taxonomy (`common/errors.ts`); structured logging with request IDs (pino); Sentry instrumentation (`src/instrument.ts`).
- **Prisma 7** over PostgreSQL, generated client in `backend/src/generated/prisma`; money as `BigInt` minor units (ADR-007).
- **Custom JWT auth** — short-lived access tokens (signed with `jose`) + server-controlled rotating refresh sessions (ADR-005). Supabase is **not** used for auth.
- **In-process background work:** the notification outbox, portal sweep, invoice reminders and payment-operation retries run inside the API process (queue/outbox tables in Postgres provide the durability boundary for outbox rows). Known risk, recorded in project memory: schedulers/queues are single-instance and the in-process queue is non-durable — do not design new features that assume a durable external queue exists.
- **Deployment:** backend on AWS EC2 (Singapore), manual deploy (fetch/pull + restart; no Docker). Production API: `api.quantixlabs.live`. Customer portal is live at `portal.quantixlabs.live`. An EC2 deploy GitHub Actions workflow exists in the repo history (`80032f9`).

## 4. Backend module map (real tree, `backend/src/modules/`)

| Module | Responsibility |
|---|---|
| `auth` | Register/login, refresh-session rotation, password reset codes (`password-reset.service.ts`). |
| `companies` | Company CRUD, team members/invitations (`member.service.ts`), onboarding (atomic all-or-nothing commit), OSM geocoding (`osm-geo.service.ts`). |
| `customers` | Customer + service-address CRUD, archive/soft-delete. |
| `requests` | Service-request lifecycle: state machine (`request.state.ts`), policy (`request.policy.ts`), conversation (`request.conversation.ts`), media + malware scanning (`request.media.ts`, `malware-scan.ts`), schemas. |
| `scheduling` | Availability engine (`availability.engine.ts`), booking gate (`booking.gate.ts`), booking service (proposals/holds), schedule routes. |
| `jobs` | Job lifecycle, status machine, policy (`job.policy.ts`), customer handshake (`handshake.service.ts`), notes/photos/parts/findings/change requests. |
| `quotes` | Quote CRUD, send/approve/decline, acceptance snapshots, revision chains. |
| `invoices` | Invoices, balance math (`invoice-balance.ts`), deposits (`deposit.service.ts`), refunds (`refund.service.ts`), disputes (`invoice-dispute.service.ts`), reminders (`invoice-reminder.service.ts`). |
| `payments` | Payment operations (`payment-operation.service.ts`), checkout sessions (`payment-session.service.ts`), provider port (`payment.port.ts`), sandbox provider (`sandbox.provider.ts`), webhook routes. |
| `portal` | Grants (`portal.grants.ts`), sessions (`portal.session.ts`), access policy (`portal.access.ts`), delivery tokens (`portal-delivery.service.ts`), sweep/deactivation (`portal-sweep.service.ts`), staff-side portal routes, customer workspace (`workspace.service.ts`). |
| `notifications` | In-app notifications, device tokens, outbox (`notification-outbox.service.ts`), email templates, Resend adapter, TextBee SMS adapter, FCM push adapter. |
| `dashboard` | Owner summary/today/alerts aggregations. |
| `tracking` | Technician live-location updates and customer-visible tracking state. |
| `ai` | Gemini conversation + typed tool calling (PARKED as a product feature — see §10). |
| `common/` | `auth` (middleware, tokens, password), `money` (`money.service.ts`), `counters` (per-company numbering), `storage` (port + Supabase adapter with `verifyUpload`), `errors`, `logger`, `observability`, `rateLimit`. |

Cross-cutting: feature flags in `backend/src/config/env.ts` gate whole subsystems at route-mount time in `src/app.ts` — e.g. `REQUESTS_ENABLED`, `BOOKING_ENABLED`, `WORKSPACE_PORTAL_ENABLED`, `PORTAL_REQUESTS_ENABLED`, `ONLINE_PAYMENTS_ENABLED`, `PAYMENT_OPERATIONS_ENABLED`, `DEPOSITS_ENABLED`, `COMPLETION_REVIEW_ENABLED`, `QUOTE_BEFORE_JOB_ENABLED`, `INVOICE_FROM_SCOPE_ENABLED`, `LIVE_TRACKING_ENABLED`, `NOTIFICATION_OUTBOX_ENABLED`, `INVOICE_REMINDERS_ENABLED`, `PORTAL_SWEEP_ENABLED`. A disabled subsystem's routes are simply not mounted (dedicated `*-disabled.test.ts` suites assert this).

## 5. Multi-tenancy & authorization design

- The tenant is `Company`. The access token carries the user + active company context; membership is verified server-side on every request — client-supplied company/role values are never trusted (rules.md §2/§6).
- Authorization is layered: `authenticate` middleware → `requireRole(...roles)` per route (`common/auth/auth.middleware.ts`) → object-level checks in services/policies (e.g. `job.policy.ts`, `request.policy.ts`) so a user can only touch rows in their company and, for technicians, their assigned work where the policy requires it.
- Schema-level backstop: composite foreign keys `(id, companyId)` across the request/job/quote/invoice/portal graph make cross-tenant references structurally impossible (see `schema.md`).
- Test suites `tenancy.test.ts`, `tenant-integrity.test.ts`, `tenant-referential-integrity.test.ts`, `route-authorization.test.ts`, `critical-authorization.test.ts` guard this.

## 6. Portal design (as coded, ADR-016/018/020)

1. Staff issue a `PortalAccessGrant` for a customer, scoped `JOB` (one job) or `WORKSPACE` (the customer's whole workspace with that company). The link token is stored **only as a hash**.
2. Delivery: the notification outbox carries only the grant reference; a single-use `PortalDeliveryToken` is minted at send time and the plaintext exists only in the worker's memory during the send.
3. The customer opens the link → grant is consumed → a `PortalSession` (hashed session token, expiry, revocation) is created. All portal API calls authenticate with the session, never with the raw link.
4. Everything a portal session does is written to `PortalAuditEvent`. Quote acceptances and payment sessions created by a customer record the `portalSessionId`.
5. Grants auto-deactivate (job completed/cancelled, max age, link unused, reissue) via the portal sweep; reasons are enumerated in `PortalDeactivationReason`.
6. The legacy `CustomerPortalToken` (30-day token) is deprecated — retained for historical rows only; no new reads/writes (ADR-020).
7. **Handshake:** verified arrival/completion is derived from the handshake (ADR-018). The 6-digit customer code is *derived, never stored*, from `PORTAL_CODE_SECRET` + job data (`handshake.service.ts`); failed attempts are counted atomically with a lockout (`handshakeFailedAttempts`, `handshakeLockedUntil`, `HANDSHAKE_MAX_ATTEMPTS`), and failure bookkeeping commits before the error is thrown so parallel wrong codes cannot bypass the lockout.

## 7. Payments design (as coded — read carefully)

Payments are the most deliberately engineered part of the codebase:

- **Ledger vs operation:** a `Payment` row is the immutable ledger entry. Every attempt first creates a `PaymentOperation` with a caller-supplied idempotency key; `@@unique([companyId, idempotencyKey])` on operations is the single choke point that makes retries safe. Operation states: `PENDING → PROCESSING → PROVIDER_ACCEPTED → COMPLETED / FAILED`, with `retryCount`/`nextRetryAt` for worker retries.
- **Provider port:** `payment.port.ts` defines `PaymentProvider` (`recordPayment`, optional `createCheckout`, `verifyWebhook`, `refund`). Business code never talks to a PSP directly.
- **Reality at this commit:** the **only** implemented adapter is the sandbox provider — an in-memory test double whose checkout page lives on Aera's own API and which exercises the same settlement path a signed webhook would. It is selected only when `PAYMENT_PROVIDER=sandbox` and is documented in code as dev/test only. **No real payment gateway (Stripe or other) is integrated yet**; choosing one is open owner decision D-1. Online checkout is also behind `ONLINE_PAYMENTS_ENABLED`.
- **Manual recording is fully supported** and is the production-real path today: staff record CASH/CARD/BANK_TRANSFER/OTHER payments through the same operation pipeline (source `STAFF`), so the ledger, idempotency and invoice-balance math are identical regardless of channel.
- **Webhooks:** mounted *before* the JSON body parser in `app.ts` (raw body needed for HMAC signature verification, 300s timestamp tolerance in the sandbox adapter); events are deduplicated by `@@unique([provider, eventId])` in `ProviderWebhookEvent`.
- **Invoice balance** is recomputed centrally (`invoice-balance.ts`); invoice status derives from totals (`DRAFT/ISSUED/PARTIALLY_PAID/PAID/VOID/OVERDUE`).
- **Deposits:** quotes can require a deposit (FIXED minor units or PERCENT basis points); the deposit amount is computed at quote-send time and frozen into `QuoteAcceptance`; deposit invoices are a separate `InvoiceKind` and credits move between invoices via `InvoiceCreditApplication` (ADR-015).
- **Refunds & disputes:** refunds are first-class rows with provider idempotency keyed by the refund row id; disputes are a full state machine with an event log.

## 8. Core flows as the code implements them

### 8.1 Service-request-first lifecycle (ADR-011/012/013)
```text
ServiceRequest (SUBMITTED)
  → NEEDS_INFO ⇄ conversation + uploads (portal or staff)
  → QUOTING → quote(s) created from the request (Quote.serviceRequestId)
  → QUOTED → customer accepts (QuoteAcceptance snapshot) → ACCEPTED
  → Job created (Job.serviceRequestId, or Job.sourceQuoteId when spawned by a quote)
  → scheduling: AppointmentProposal windows → pick → AppointmentHold → confirmed slot
  → Job execution → Invoice (Invoice.serviceRequestId keeps the thread)
```
Cardinality rules (ADR-013): a request can have many quotes and jobs over its life; a quote spawns at most one job via `sourceQuoteId`; an invoice attaches to at most one job (`@@unique([companyId, jobId])`).

### 8.2 Classic staff flow (still fully supported)
```text
Customer → Job (direct, STAFF) → Quote (optional, JobQuotes) → Schedule/Dispatch
→ Technician execution → Invoice → Payment → Review
```
Steps are flexible: a job does not require a quote (quote-before-job is a flag, `QUOTE_BEFORE_JOB_ENABLED`), and a quote does not require a job (`basisJobId` links a quote to the diagnostic job it came from).

### 8.3 Job state machine
`NEW → QUOTING → SCHEDULED → EN_ROUTE → IN_PROGRESS → WAITING_PARTS → COMPLETED / CANCELLED`, every transition written to `JobStatusHistory` with actor + reason. Completion may require review (`Company.requireCompletionReview` + `Job.reviewState`, ADR-017) and/or customer handshake verification (§6.7). Completing a job can generate the draft invoice from the approved quote or logged parts (technician completion screen).

### 8.4 Scheduling
The availability engine combines company business hours, technician working hours, time off, skills, existing jobs, holds and the company's `travelBufferMinutes` and `serviceRadiusKm`/zones. Two booking modes per company: `DISPATCHER_CONFIRMS` (staff propose/confirm) and `SELF_SERVE_WINDOWS` (customer picks from proposed windows via portal). Booking is additive and server-authoritative (ADR-018 in the repo's numbering — see CHANGES.md note on ADR numbering).

## 9. Flutter codebase layout (real tree)

```text
lib/
  main.dart
  core/
    config/      app_config
    network/     api_client, api_response, portal client factory (io/web)
    router/      app_router (go_router), route_guard, app_scaffold
    theme/       aera_colors, aera_typography, aera_spacing, aera_radii, aera_theme
    widgets/     aera_button, aera_card, aera_metric_card, aera_status_chip,
                 aera_text_field, aera_app_bar, aera_bottom_nav, dialogs
    utils/       map links, sentry scrubbing
  features/      (each: data/ repositories, providers/ Riverpod state, screens/widgets)
    auth · onboarding · dashboard · calendar · customers · jobs · requests
    quotes · invoices · technician · field · team · settings · portal
    ai (parked) · more
test/            widget/feature tests (e.g. portal bootstrap, requests screen)
```
Maps are OpenStreetMap (`flutter_map` + `latlong2`); device location via `geolocator` (technician tracking); photos via `image_picker`; crash reporting via Sentry with PII scrubbing (`sentry_scrub.dart`).

**Offline — honest current state:** there is **no offline job-completion outbox in the Flutter app today**. Code search at this commit finds offline handling limited to session-preservation on network failure in `api_client.dart` (a network error does not log the user out). Offline-first technician execution is a **PLANNED V1 build** (see `phases.md`), not an existing capability — do not describe it as built.

## 10. AI — parked, and V2 direction

- **In-app assistant (PARKED):** `modules/ai` implements Gemini conversations with typed, company-scoped tools (ADR-010: the model is a tool caller, never an authority; it receives no direct DB access). The product decision (Dec 2026) parks this feature — it exists in code and tests but is not V1 scope and must not be extended or marketed until un-parked by an explicit decision.
- **V2 (planned):** the missed-call voice agent (Retell + n8n today, standalone) integrates into Aera's API — availability, customer, request/job creation — as a later phase. Nothing of that integration exists in this codebase yet.

## 11. Architecture rules (binding summary — full text in rules.md)

Modular monolith first; server is the source of truth; tenant isolation on every query; money only as BigInt minor units; idempotency on money/scheduling mutations; integrations behind ports/adapters; no new subsystem without a feature flag where the existing pattern uses one; architecture changes are never made silently by a coding agent.
