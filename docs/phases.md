# Aera — Phases (Roadmap)

> The governing roadmap, consistent with the locked gap-fulfilment plan and the closed V1 scope (Dec 2026). Work is done in **one small spec pack per task group**; each task is small, in dependency order, with a one-line done-criterion. Nothing outside these phases gets built without a new explicit decision from Moiz. History note: the repo's own `docs/plan.md` at HEAD contains the original build phases 0–13 and the "Aera v2 Phases 1–8" implementation record — those are **history** (already executed). The phases below are what remains.

## Phase 0 — Close-out & trust (before any new feature)

- **0.1 Re-verify the P1 fixes at current HEAD (`6c35294`).** The payment-operation/ledger race fix and the upload-verification fix were test-verified at `5aec3fe` (payments 21/21, photo-upload security 5/5); payment code changed afterwards. *Done when:* the payment test files and `photo-upload-security.test.ts` are run against a fresh test DB at `6c35294` and the pass counts are recorded.
- **0.2 Decide the photo signature-bytes question.** Upload type is currently checked from storage Content-Type metadata, not the file's magic bytes. *Done when:* Moiz decides — accept metadata check for V1, or add a small signature-bytes check (JPEG/PNG/WebP) as its own mini-pack before Phase 1.
- **0.3 Resolve the stashed payment-session WIP.** An uncommitted stash ("WIP parked 8 Dec — payment session + docs cleanup") sits on Moiz's Windows clone: payment-session service/schema/test changes, two untracked migrations, and deletions of 12 old docs files. Contents are unreviewed. *Done when:* with Claude, the stash is either reviewed → tested → committed, or deliberately dropped; no new payment work starts before this. (The docs deletions may be accepted as part of adopting this v2 docs set — decide explicitly, don't let them ride along silently.)
- **0.4 Run DB-4 — full live portal sign-in acceptance.** End-to-end on production: issue a grant, open the link as a customer, session, quote view, handshake. *Done when:* the full flow passes live and is recorded; only then may the demo be called proven.
- **0.5 Adopt this docs set.** Replace the repo's stale docs with this v2 set (`context.md`, `PRD.md`, `ERD.md`, `architecture.md`, `schema.md`, `design.md`, `phases.md`, `rules.md`) via one reviewed commit by Moiz. *Done when:* the repo `docs/` matches this set and Claude's Project Knowledge is re-uploaded from it.

## Phase 1 — V1 product builds

### Equipment records
- **1.1** Schema: `Equipment` model (company-scoped; customer + service address links; make/model/serial/install date; nameplate photo object key) + migration. *Done when:* migration applies on a fresh DB and tenant-integrity tests cover the new FKs.
- **1.2** Backend: equipment CRUD API (manager roles write; read per access matrix) + tests. *Done when:* CRUD + cross-tenant denial tests pass.
- **1.3** Field flow: tech attaches/links a unit on a job (photo-first), migrating the job-finding `equipmentInfo` habit to the real record. *Done when:* a tech can create a unit from the job screen and it appears on the address.
- **1.4** Office views: units per customer/address + age surfacing (replacement conversation trigger). *Done when:* owner can list units by address with age shown.

### Service agreements
- **1.5** Schema: `ServiceAgreement` model (customer, optional equipment link, visits owed/done counters or visit records, billing terms, renewal date, status) + migration. *Done when:* migration + tenant tests pass.
- **1.6** Backend: agreement CRUD + visit consumption from completed jobs. *Done when:* completing a covered job decrements visits-owed in tests.
- **1.7** Renewal surfacing: renewals-due list for the office (feeds task 1.14). *Done when:* agreements expiring in a window are queryable via API.

### Accounting sync — shared engine first
- **1.8** Schema: accounting connection + external-ID mapping + sync-run models (tokens stored encrypted; design per `architecture.md` planned section in the repo history + rules in `rules.md`). *Done when:* schema reviewed against idempotency rules and migrated.
- **1.9** Sync engine: customers → invoices → payments, one direction rules documented, idempotent re-runs, error surfacing per record. *Done when:* running sync twice produces zero duplicates in tests.
- **1.10** QuickBooks Online connector: OAuth connect per company + first sync. *Done when:* a sandbox QBO company syncs customers/invoices/payments end-to-end.
- **1.11** Xero connector on the same engine. *Done when:* a Xero test org syncs the same three entity types through the shared engine (no forked logic).
- **1.12** Plain-words connect UX (see `design.md` §8). *Done when:* the connect flow copy passes the "owner at 10pm" test with no developer terms.

### Offline-first technician execution
- **1.13** On-device outbox + client idempotency keys for job execution writes (status, notes, photos, parts, completion), per-job ordering, sync-on-reconnect with server authoritative. *Done when:* the airplane-mode test passes — full job completed offline, zero data loss, clean sync.

### Owner visibility & revenue recovery
- **1.14** Five-number owner report (revenue per tech, callback rate, agreement renewals due, average ticket, unsold quotes waiting) as a pre-built view + scheduled delivery via the existing outbox. *Done when:* the five numbers render from live data for a test company.
- **1.15** Starter HVAC pricebook: priced services (extending `CompanyService` or a price model — spec-pack decision), pre-loaded at onboarding, owner-editable, good/better/best on quotes. *Done when:* a new company onboards with the starter pricebook and can quote from it without manual price entry.
- **1.16** Unsold-quote follow-up queue: sent/unanswered and approved-but-uninvoiced quotes surface in one office queue. *Done when:* the queue lists a seeded stale quote and clears when it converts or is declined.

### UX clean-up pass (after the builds it touches exist)
- **1.17** Technician job screen pass (one screen, big targets, visible sync state). *Done when:* the field flow completes in the fewest-taps audit against `design.md` §8.
- **1.18** Owner home pass (today's jobs + five numbers in 5 seconds). *Done when:* the home screen shows 1.14's numbers with no navigation.
- **1.19** Same-day dispatch board pass (re-cut the day: reassign/reschedule in-flow). *Done when:* an emergency job can be inserted and a tech reassigned from the board in ≤3 actions.
- **1.20** Customer portal polish (wording/spacing/clarity only). *Done when:* polish diff touches no portal behaviour or API.

## Phase 2 — Business system (mostly not code)

- **2.1** Publish flat per-shop pricing (one number, everything included, annual discount ≤15%). *Done when:* the pricing page is live and a pilot shop can state its total monthly cost in one number.
- **2.2** Anti-hostage terms in product: month-to-month, in-app cancellation, free full data export at any time. *Done when:* export works end-to-end for a test company and cancellation is completable in-app.
- **2.3** 48-hour done-for-you onboarding process (import from QuickBooks/spreadsheet/previous tool; go-live = first real job completed). *Done when:* one pilot shop goes from signup to first completed job in <48h using the process.
- **2.4** Human support promise: published channels + response times, hours covering early-morning dispatch in the customer's timezone. *Done when:* the promise is published and the support channel is staffed per the rota.

## Phase 3 — V2: voice-agent integration

- **3.1** Aera API surface for the agent: tenant resolution by dialled number, availability read, request/customer/unit creation endpoints (agent-authenticated, audited). *Done when:* a test call creates a real request + customer in a test company.
- **3.2** Retell ↔ Aera integration replacing the standalone n8n/Google plumbing for integrated customers (standalone agent remains a separate product for non-Aera customers). *Done when:* a missed call becomes a booked job in Aera end-to-end.
- **3.3** Emergency triage rules in the integrated flow (e.g. gas smell → human escalation; urgent-but-running → earliest slot marked URGENT). *Done when:* scripted emergency test calls follow the escalation rules.
- **3.4** Proof dashboard from the shop's own call log (calls answered, jobs booked, ticket value). *Done when:* week-1 numbers for a pilot shop come only from its own log — never borrowed industry statistics.
- **3.5** Outbound unsold-quote follow-up by the agent (builds on 1.16). *Done when:* a stale quote receives an agent follow-up call and the outcome is recorded on the quote.

## Never in any phase (locked)

Payroll engine · native accounting/tax engine · warehouse/multi-location inventory · commercial project management/WIP · fleet GPS/dashcams · marketing suite · custom report builder · multi-trade pricebooks (V1) · open API/marketplace · un-parking the in-app AI assistant without a new explicit decision.
