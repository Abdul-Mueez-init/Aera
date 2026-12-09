# Aera — Project Context

> This is the complete context for the Aera project: what it is, who it serves, why it exists, what has been decided, and where it honestly stands. Read this first. Technical truth lives in `schema.md`, `ERD.md`, `architecture.md` and the repo itself at commit `6c35294` — where this file and the code disagree, **the code wins**.

## 1. What Aera is

Aera is a **mobile-first field-service operating system for small service businesses** — the software a small HVAC shop runs its whole day on: from the customer's first service request to the final payment and review.

One sentence version: **from the first service request to the final payment, every job has one source of truth.**

- Multi-tenant SaaS: each business is a `Company`; companies never see each other's data.
- Staff (owner, dispatcher, technicians) work in a Flutter app.
- End customers use a secure web portal — no account, no password: a scoped, expiring link that becomes a session.
- Backend: Express 5 / TypeScript REST API (`/api/v1`) → Prisma → PostgreSQL (Supabase-hosted). Supabase is Postgres + private photo storage only; Aera's auth is its own JWT system.

## 2. Who uses it

### The shop (our customer)
- **Wedge ICP (who V1 is built and sold for):** owner-run **residential HVAC** businesses, **2–12 technicians**, no full-time dispatcher/CSR — the owner is the office. USA Sun Belt first.
- **Long-term ICP:** service businesses of 2–25 technicians (HVAC first; appliance, plumbing, electrical and similar trades later). The data model is already trade-neutral; the product language and V1 features are HVAC-first on purpose.
- Too small for ServiceTitan economics; under-served by Jobber/Housecall Pro on the HVAC essentials (equipment records, maintenance agreements).

### The people inside the shop
- **Owner** — runs everything. Wants: no lost calls/jobs, today's picture in seconds, money owed visible, proof the work was done. Often doing this at 10pm with no training and no patience.
- **Dispatcher** (in bigger shops; in wedge shops this is also the owner) — wants a schedule that can be re-cut around emergencies, quick assignment/reassignment, customer context at hand.
- **Technician** — wants today's jobs on one screen, big tap targets, address/navigation, the customer's problem and history, and a fast way to log notes, photos, parts and completion — including in basements and plant rooms where signal dies.

### The shop's customer (homeowner)
Wants: to be heard when they ask for help, clear appointment windows, to approve a quote before work starts, proof of what was done, an invoice they can pay and dispute if wrong, and to say how it went. They interact only through the portal.

## 3. Their real day (why the flow is shaped the way it is)

A call or web request comes in → someone writes it down before it is lost → the shop figures out what it needs (sometimes an inspection first) → a price is quoted and approved → a slot is booked around the techs' real availability → the tech drives, works, photographs, logs parts → the customer confirms the work → an invoice goes out → money is collected → the customer reviews. Every serious competitor converged on this same flow because it mirrors the real day. Aera keeps the flow and removes the friction inside it — and keeps steps skippable: a simple diagnostic visit is never forced through a formal quote.

## 4. Why Aera exists — the gaps it attacks

From the competitor deep audit (ServiceTitan, Housecall Pro, Jobber, FieldEdge, Workiz, Simpro, Aptora) and the locked gap-fulfilment plan. Each gap is a documented pattern of real user complaints:

1. **Cost creep** — per-tech/per-user pricing, promo cliffs, must-haves (QuickBooks sync, service plans, proposals) gated behind top tiers and add-ons.
2. **Contracts & data hostage** — 12-month+ terms, cancellation friction, exports hard to get; shops fear switching in both directions.
3. **Complexity & months-long onboarding** — products built for shops with an office manager; a 2–12-tech shop has none. Shops report paying for a year without ever going live.
4. **Mobile crashes & no real offline** — field apps that freeze, and "offline" that is view-only where signal actually dies.
5. **Unreachable support** — chatbot-only paths, weeks-long waits, phone support tier-gated.
6. **Payment holds & forced processors** — held payouts, headline rates that grow at checkout, no choice of processor.
7. **Missing equipment records & maintenance agreements** — the AC unit at an address (make/model/serial/age) is where replacement money lives, yet the simple tools have no unit object and gate agreements to top tiers.
8. **Weak owner reporting** — reports that answer nothing without an admin to extract them.
9. **Dispatch built for planned work, not emergencies** — small-shop days are re-cut constantly around no-heat/no-cool calls.
10. **Missed calls = lost jobs** — after-hours and peak-season calls that never call back; incumbents' AI answering is an add-on or enterprise-only and can bill per call including spam.

Aera's answers (locked): flat published per-shop pricing, month-to-month, cancel in-app, free data export; 48-hour done-for-you onboarding with a starter HVAC pricebook; human support; equipment + agreement records included, never gated; offline-first technician execution; a five-number owner report; same-day dispatch board built for re-cutting; handshake-verified completion through the secure portal (already built); and in V2, a missed-call voice agent integrated into Aera that never bills spam calls.

## 5. Locked decisions (do not re-open without Moiz's explicit new decision)

- **Resume, not restart.** The current codebase is the product. Its bulk is the business problem itself (multi-tenancy, auth, money, scheduling), not waste.
- **V1 scope is CLOSED** (full list in `phases.md`): the core flow as built; Phase 0 close-out; Equipment records + Service Agreements; QuickBooks Online **and** Xero via one shared sync layer (customers/invoices/payments only, OAuth per company, idempotent); a focused UX clean-up pass (not a redesign); offline-first technician job completion; the 5-number owner report; starter HVAC pricebook; unsold-quote follow-up queue.
- **V2:** AI missed-call voice-agent integration into Aera. Until then the standalone Retell + n8n agent is a **separate sellable product**, not part of Aera V1.
- **PARKED (off, not deleted, not V1):** the in-app Gemini AI assistant and notification extras beyond the core set.
- **NEVER BUILD:** payroll engine; native accounting or tax engine (connect to QuickBooks/Xero instead); warehouse/multi-location inventory; commercial project management/WIP/progress billing; fleet GPS/dashcams; marketing suite; custom report builder; multi-trade pricebooks (in V1); open API/marketplace.
- **Working method:** project docs are updated first; then one small spec pack per feature; patches are verified against their pack before commit; Moiz alone is author/committer of every commit.

## 6. Business model (context, not code)

- Aera is sold done-for-you to a first customer and/or as SaaS; a full sale of Aera itself has an approved asking range (see Moiz's business files — not repeated here because prices are business decisions, not product facts).
- The standalone voice agent is priced and sold separately today.
- Inside the product: Aera does **not** yet bill its own customers (no subscription models in the schema), and the shops' own card checkout runs only through the sandbox payment provider in code today (see `architecture.md` §7) — manual payment recording is the real path.

## 7. Current status — stated honestly (at commit `6c35294`)

**Built and in the repo (56 Prisma models, 43 enums, 14 backend modules, 70 backend test files):**
- Full customer-to-cash flow, **plus** the service-request-first lifecycle (requests → quotes → jobs → invoices) with proposals/holds booking.
- Custom JWT auth with rotating refresh sessions; role-based access (OWNER/DISPATCHER/TECHNICIAN); composite-FK tenant isolation.
- Secure customer portal: grants → sessions, handshake code, quote acceptance snapshots, disputes, reviews, request messaging/uploads, live tracking (flagged).
- Payments: idempotent payment operations, ledger, refunds, disputes, deposit invoices + credits, checkout sessions + webhooks **behind a provider port whose only adapter is the sandbox provider**.
- Notifications: in-app + durable outbox (email via Resend, SMS via TextBee, push via FCM), all feature-flagged.
- Production: backend live on AWS EC2 (Singapore), API at `api.quantixlabs.live`, portal at `portal.quantixlabs.live`.

**Verification status — read before claiming anything is "proven":**
- The two Phase-0 P1 fixes (payment-operation/ledger race; upload verification) were **verified by test runs at the old commit `5aec3fe`** (payment tests 21/21, photo-upload security 5/5). Payment code changed in later commits. **Re-verification at `6c35294` is still pending** — it is Phase 0 task 0.1 in `phases.md`.
- **DB-4 — the full live portal sign-in acceptance — has never been run.** The demo must not be described as proven until it passes.
- A stash of uncommitted payment-session work exists on Moiz's Windows clone (parked 8 Dec 2026, contents unreviewed). It must be resolved with Claude before any new payment work starts (Phase 0 task 0.3).

**Planned, not built:** Equipment records; Service Agreements; QuickBooks/Xero sync; offline-first job completion; 5-number owner report as a delivered report; starter pricebook with prices; unsold-quote follow-up queue; UX clean-up pass; any real payment gateway.

## 8. Product principles (from the repo's own context, still binding)

- Fast by default; low cognitive load — a dispatcher understands today in seconds.
- The backend is the source of truth; the app is a client, not an authority.
- Safe multi-tenancy even against a tampering client.
- Money, scheduling and customer-state changes are idempotent or transaction-safe.
- Evidence over decoration: photos, handshake, audit trails — not animations.
